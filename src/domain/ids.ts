/** UUID ordenado por tempo (v7): único entre instâncias e amigável para índices. */
export function newId(): string {
  return Bun.randomUUIDv7();
}
