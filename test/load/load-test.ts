/**
 * bun run test:load
 *
 * Gera tráfego concorrente de BET/WIN contra um ambiente rodando (padrão: as 3 instâncias do docker compose),
 * parte dele em poucas wallets "quentes" para provocar disputa de lock, mais 10% de duplicatas propositais.
 * Mostra throughput, percentis de latência, taxa de erro, conflitos de lock e lag do outbox.
 *
 * Variáveis: LOAD_URLS (separadas por vírgula), LOAD_DURATION_S (30), LOAD_CONCURRENCY (50), LOAD_WALLETS (100), LOAD_HOT_WALLETS (5)
 */
export {};

const urls = (process.env.LOAD_URLS ?? 'http://localhost:3000,http://localhost:3001,http://localhost:3002').split(',');
const durationS = Number(process.env.LOAD_DURATION_S ?? 30);
const concurrency = Number(process.env.LOAD_CONCURRENCY ?? 50);
const walletCount = Number(process.env.LOAD_WALLETS ?? 100);
const hotCount = Number(process.env.LOAD_HOT_WALLETS ?? 5);

interface Wallet {
  id: string;
  playerId: string;
}

const pick = <T>(items: T[]): T => items[Math.floor(Math.random() * items.length)]!;

async function json(url: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function metric(name: string): Promise<number> {
  let total = 0;
  for (const url of urls) {
    const text = await (await fetch(`${url}/metrics`)).text();
    for (const line of text.split('\n')) if (line.startsWith(name)) total += Number(line.split(' ').at(-1));
  }
  return total;
}

const wallets: Wallet[] = [];
for (let i = 0; i < walletCount; i++) {
  const res = await json(`${pick(urls)}/wallets`, { playerId: crypto.randomUUID(), initialBalance: { amount: '100000.00', currency: 'BRL' } });
  wallets.push(res.body as Wallet);
}
const hot = wallets.slice(0, hotCount);
const conflictsBefore = await metric('wagering_lock_conflicts_total');

const latencies: number[] = [];
const statuses = new Map<number, number>();
const sent: Array<{ body: Record<string, unknown>; key: string }> = [];
const deadline = Date.now() + durationS * 1000;

async function worker() {
  while (Date.now() < deadline) {
    let request: { body: Record<string, unknown>; key: string };
    if (sent.length > 0 && Math.random() < 0.1) {
      request = pick(sent); // duplicata proposital
    } else {
      const wallet = Math.random() < 0.3 ? pick(hot) : pick(wallets);
      const externalTransactionId = crypto.randomUUID();
      request = {
        key: `load:${externalTransactionId}`,
        body: {
          providerId: 'load',
          externalTransactionId,
          playerId: wallet.playerId,
          walletId: wallet.id,
          roundId: 'r',
          gameId: 'g',
          kind: Math.random() < 0.7 ? 'BET' : 'WIN',
          money: { amount: (1 + Math.floor(Math.random() * 1000) / 100).toFixed(2), currency: 'BRL' },
        },
      };
      sent.push(request);
    }
    const started = performance.now();
    try {
      const res = await json(`${pick(urls)}/wagering/transactions`, request.body, { 'Idempotency-Key': request.key });
      statuses.set(res.status, (statuses.get(res.status) ?? 0) + 1);
    } catch {
      statuses.set(0, (statuses.get(0) ?? 0) + 1);
    }
    latencies.push(performance.now() - started);
  }
}

console.log(`carga: ${urls.length} instância(s), ${concurrency} clientes concorrentes, ${durationS}s, ${walletCount} wallets (${hotCount} quentes)`);
const started = Date.now();
await Promise.all(Array.from({ length: concurrency }, worker));
const elapsedS = (Date.now() - started) / 1000;

latencies.sort((a, b) => a - b);
const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))]!.toFixed(1);
const errors = [...statuses].filter(([s]) => s === 0 || s >= 500).reduce((n, [, c]) => n + c, 0);

let reconciled = 0;
for (const wallet of wallets) {
  const res = await json(`${pick(urls)}/wallets/${wallet.id}/reconciliation`, {});
  if (res.body.consistent) reconciled++;
}

console.table({
  requisicoes: latencies.length,
  throughput_rps: Number((latencies.length / elapsedS).toFixed(1)),
  p50_ms: Number(pct(50)),
  p95_ms: Number(pct(95)),
  p99_ms: Number(pct(99)),
  taxa_de_erro: Number((errors / latencies.length).toFixed(4)),
  conflitos_de_lock: (await metric('wagering_lock_conflicts_total')) - conflictsBefore,
  lag_outbox_s: await metric('wagering_outbox_lag_seconds'),
  wallets_consistentes: `${reconciled}/${wallets.length}`,
});
console.log('status HTTP:', Object.fromEntries(statuses));
