import { CurrencyMismatchError, InvalidMoneyError } from './errors';

export interface MoneyProps {
  amount: string; // string decimal com escala 2, ex.: "25.00"
  currency: string; // ISO-4217
}

/** Não negativo, até 18 dígitos inteiros (cabe em NUMERIC(20,2)), até 2 casas. Sem sinal, expoente ou zeros à esquerda. */
const INPUT_AMOUNT = /^(0|[1-9]\d{0,17})(\.\d{1,2})?$/;
/** Valores lidos do banco ou produzidos internamente podem ser negativos (ex.: diferença da reconciliação). */
const STORED_AMOUNT = /^-?\d{1,18}(\.\d{1,2})?$/;
const CURRENCY = /^[A-Z]{3}$/;
const SCALE = 100n;

/**
 * Valor monetário imutável. Internamente é um número inteiro de centavos (bigint):
 * nunca há ponto flutuante e nunca há arredondamento.
 */
export class Money {
  private constructor(
    private readonly minorUnits: bigint,
    readonly currency: string,
  ) {}

  static from(props: MoneyProps): Money {
    if (props === null || typeof props !== 'object') {
      throw new InvalidMoneyError('money deve ser um objeto com amount e currency');
    }
    const { amount, currency } = props;
    if (typeof amount !== 'string' || !INPUT_AMOUNT.test(amount)) {
      throw new InvalidMoneyError(
        `amount inválido ${JSON.stringify(amount)}: esperada string decimal não negativa com no máximo 2 casas decimais`,
      );
    }
    return new Money(parseMinorUnits(amount), assertCurrency(currency));
  }

  static fromStorage(amount: string, currency: string): Money {
    if (!STORED_AMOUNT.test(amount)) {
      throw new InvalidMoneyError(`amount persistido inválido ${JSON.stringify(amount)}`);
    }
    return new Money(parseMinorUnits(amount), assertCurrency(currency));
  }

  static zero(currency: string): Money {
    return new Money(0n, assertCurrency(currency));
  }

  get amount(): string {
    const negative = this.minorUnits < 0n;
    const abs = negative ? -this.minorUnits : this.minorUnits;
    const text = `${abs / SCALE}.${(abs % SCALE).toString().padStart(2, '0')}`;
    return negative ? `-${text}` : text;
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits + other.minorUnits, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.minorUnits - other.minorUnits, this.currency);
  }

  negate(): Money {
    return new Money(-this.minorUnits, this.currency);
  }

  isZero(): boolean {
    return this.minorUnits === 0n;
  }

  isPositive(): boolean {
    return this.minorUnits > 0n;
  }

  isNegative(): boolean {
    return this.minorUnits < 0n;
  }

  isLessThan(other: Money): boolean {
    this.assertSameCurrency(other);
    return this.minorUnits < other.minorUnits;
  }

  equals(other: Money): boolean {
    return this.currency === other.currency && this.minorUnits === other.minorUnits;
  }

  toJSON(): MoneyProps {
    return { amount: this.amount, currency: this.currency };
  }

  toString(): string {
    return `${this.amount} ${this.currency}`;
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new CurrencyMismatchError(`não é possível combinar ${this.currency} com ${other.currency}`);
    }
  }
}

function parseMinorUnits(amount: string): bigint {
  const negative = amount.startsWith('-');
  const [whole = '0', fraction = ''] = (negative ? amount.slice(1) : amount).split('.');
  const value = BigInt(whole) * SCALE + BigInt(fraction.padEnd(2, '0'));
  return negative ? -value : value;
}

function assertCurrency(currency: unknown): string {
  if (typeof currency !== 'string' || !CURRENCY.test(currency)) {
    throw new InvalidMoneyError(`currency inválida ${JSON.stringify(currency)}: esperado código ISO-4217`);
  }
  return currency;
}
