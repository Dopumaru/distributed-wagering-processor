import { describe, expect, test } from 'bun:test';
import { CurrencyMismatchError, InvalidMoneyError } from '../../src/domain/errors';
import { Money } from '../../src/domain/money';

const brl = (amount: string) => Money.from({ amount, currency: 'BRL' });

describe('Money', () => {
  test('sempre serializa com escala 2', () => {
    expect(brl('25').amount).toBe('25.00');
    expect(brl('25.5').amount).toBe('25.50');
    expect(brl('0.05').amount).toBe('0.05');
    expect(brl('25.5').toJSON()).toEqual({ amount: '25.50', currency: 'BRL' });
    expect(brl('25.5').toString()).toBe('25.50 BRL');
  });

  test('é exato onde ponto flutuante não é (0.1 + 0.2)', () => {
    expect(brl('0.10').add(brl('0.20')).amount).toBe('0.30');
    expect(brl('999999999999999999.99').subtract(brl('0.01')).amount).toBe('999999999999999999.98');
  });

  test.each([
    ['NaN'], ['Infinity'], ['-Infinity'], ['1e3'], ['1E3'], [''], [' '], ['10.001'], ['-1.00'], ['+1.00'],
    ['01.00'], ['1.'], ['.5'], ['1,00'], ['abc'], ['1 000.00'], ['1234567890123456789.00'],
  ])('rejeita amount de entrada inválido %p', (amount) => {
    expect(() => brl(amount)).toThrow(InvalidMoneyError);
  });

  test.each([[25], [null], [undefined], [{}]])('rejeita amount que não é string %p', (amount) => {
    expect(() => Money.from({ amount: amount as unknown as string, currency: 'BRL' })).toThrow(InvalidMoneyError);
  });

  test.each([['brl'], ['BR'], ['BRLX'], [''], ['12A']])('rejeita currency inválida %p', (currency) => {
    expect(() => Money.from({ amount: '1.00', currency })).toThrow(InvalidMoneyError);
  });

  test('nunca arredonda: mais de 2 casas é rejeitado', () => {
    expect(() => brl('0.005')).toThrow(InvalidMoneyError);
    expect(() => brl('10.999')).toThrow(InvalidMoneyError);
  });

  test('é imutável: as operações devolvem novas instâncias', () => {
    const a = brl('10.00');
    const b = a.add(brl('5.00'));
    expect(a.amount).toBe('10.00');
    expect(b.amount).toBe('15.00');
    expect(b).not.toBe(a);
  });

  test('negate, sinal e comparações', () => {
    const negative = brl('3.50').negate();
    expect(negative.amount).toBe('-3.50');
    expect(negative.isNegative()).toBe(true);
    expect(Money.zero('BRL').isZero()).toBe(true);
    expect(brl('0.01').isPositive()).toBe(true);
    expect(brl('1.00').isLessThan(brl('1.01'))).toBe(true);
    expect(brl('1.00').equals(brl('1'))).toBe(true);
    expect(brl('5.00').subtract(brl('7.25')).amount).toBe('-2.25');
  });

  test('operações entre moedas diferentes lançam erro de domínio', () => {
    const usd = Money.from({ amount: '1.00', currency: 'USD' });
    expect(() => brl('1.00').add(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl('1.00').subtract(usd)).toThrow(CurrencyMismatchError);
    expect(() => brl('1.00').isLessThan(usd)).toThrow(CurrencyMismatchError);
    expect(brl('1.00').equals(usd)).toBe(false);
  });

  test('fromStorage aceita a representação NUMERIC, inclusive negativos', () => {
    expect(Money.fromStorage('975.00', 'BRL').amount).toBe('975.00');
    expect(Money.fromStorage('-5.5', 'BRL').amount).toBe('-5.50');
    expect(() => Money.fromStorage('1e5', 'BRL')).toThrow(InvalidMoneyError);
  });
});
