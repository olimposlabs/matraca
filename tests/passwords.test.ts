import { describe, expect, it } from 'vitest';
import { createPasswordProvider, validatePassword } from '../server/passwords.js';

describe('AV02: Argon2id e admissão de trabalho de senha', () => {
  it('gera salts distintos, preserva o segredo exato e verifica PHC real', async () => {
    const provider = createPasswordProvider();
    const secret = '  Uma frase sintética com acentuação 48!  ';
    const first = await provider.hash(secret), second = await provider.hash(secret);
    expect(first).toMatch(/^\$argon2id\$v=19\$/u);
    expect(second).toMatch(/^\$argon2id\$v=19\$/u);
    expect(first).not.toBe(second);
    expect(first).not.toContain(secret);
    expect(await provider.verify(first, secret)).toBe(true);
    expect(await provider.verify(second, secret)).toBe(true);
    expect(await provider.verify(first, secret.trim())).toBe(false);
    expect(await provider.verify(first, 'Uma frase incorreta de teste 29!')).toBe(false);
    expect(provider.needsRehash(first)).toBe(false);
  });

  it('admite uma operação e uma espera, rejeita excesso e recupera a capacidade', async () => {
    const provider = createPasswordProvider({ maxConcurrent: 1, maxQueued: 1 });
    const first = provider.hash('Primeira operação sintética 11!');
    const second = provider.hash('Segunda operação sintética 22!');
    const rejected = provider.hash('Terceira operação sintética 33!');
    await expect(rejected).rejects.toMatchObject({ statusCode: 429 });
    const [one, two] = await Promise.all([first, second]);
    expect(await provider.verify(one, 'Primeira operação sintética 11!')).toBe(true);
    expect(await provider.verify(two, 'Segunda operação sintética 22!')).toBe(true);
    expect(await provider.verify(await provider.hash('Nova operação após liberar 44!'), 'Nova operação após liberar 44!')).toBe(true);
  });

  it('verificação usa o mesmo limite de admissão do hash', async () => {
    const provider = createPasswordProvider({ maxConcurrent: 1, maxQueued: 0 });
    const encoded = await provider.hash('Senha para verificação sintética 55!');
    const running = provider.verify(encoded, 'Senha para verificação sintética 55!');
    const rejected = provider.hash('Outro trabalho de senha sintética 66!');
    await expect(rejected).rejects.toMatchObject({ statusCode: 429 });
    expect(await running).toBe(true);
    expect(await provider.verify(encoded, 'Senha incorreta para teste 77!')).toBe(false);
  });

  it('aceita frases, espaços e 64–128 caracteres, aplicando NFC explicitamente', () => {
    const unicode = 'Formação de uma senha sintética 31!';
    expect(validatePassword(unicode.normalize('NFD'))).toBe(unicode);
    expect(validatePassword('  Uma frase com espaços 42!  ')).toBe('  Uma frase com espaços 42!  ');
    expect(validatePassword('aB3!'.repeat(16))).toHaveLength(64);
    expect(validatePassword('aB3!'.repeat(32))).toHaveLength(128);
    expect([...validatePassword('🔑a'.repeat(64))]).toHaveLength(128);
  });

  it.each(['curta 123!', 'PASSWORDPASSWORD', 'x'.repeat(30), 'aB3!'.repeat(32) + 'X'])(
    'rejeita senha fora da política sem criar um hash: caso %#', async candidate => {
      expect(() => validatePassword(candidate)).toThrow();
      const provider = createPasswordProvider({ maxConcurrent: 1, maxQueued: 0 });
      await expect(provider.hash(candidate)).rejects.toMatchObject({ statusCode: 400 });
      const valid = 'A fila continua disponível depois 73!';
      expect(await provider.verify(await provider.hash(valid), valid)).toBe(true);
    },
  );

  it('recusa PHC malformado ou com custo excessivo sem executar a configuração recebida', async () => {
    const provider = createPasswordProvider();
    const encoded = await provider.hash('Verificação limitada de hash 81!');
    const excessive = encoded.replace('m=19456', 'm=999999999');
    for (const invalid of ['texto sem hash', excessive, '$argon2id$' + 'x'.repeat(600)]) {
      expect(await provider.verify(invalid, 'Verificação limitada de hash 81!')).toBe(false);
      expect(provider.needsRehash(invalid)).toBe(true);
    }
  });
});
