import crypto from 'crypto';
import { env } from '../config/env.js';
import { createLogger } from './logger.js';

const log = createLogger('encryption');


const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96 bits recomendado para GCM
const PREFIX = 'enc:v1:';

function getDerivedKey(): Buffer {
  const secret = env.JWT_SECRET || 'conformia-default-fallback-encryption-secret-key-32b';
  return crypto.scryptSync(secret, 'conformia-model-keys-salt-v1', 32);
}

/**
 * T32: Cifra em repouso a chave de API de modelos de IA utilizando AES-256-GCM
 */
export function encryptModelApiKey(plainKey: string | null | undefined): string | null {
  if (!plainKey || typeof plainKey !== 'string' || plainKey.trim() === '') {
    return null;
  }

  // Se já estiver cifrado, evita dupla cifragem
  if (plainKey.startsWith(PREFIX)) {
    return plainKey;
  }

  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, getDerivedKey(), iv);
  
  let ciphertext = cipher.update(plainKey.trim(), 'utf8', 'hex');
  ciphertext += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');

  return `${PREFIX}${iv.toString('hex')}:${authTag}:${ciphertext}`;
}

/**
 * T32: Decifra a chave de API em repouso para uso em runtime
 */
export function decryptModelApiKey(storedValue: string | null | undefined): string | null {
  if (!storedValue || typeof storedValue !== 'string' || storedValue.trim() === '') {
    return null;
  }

  // Se não possuir o prefixo do envelope criptográfico, retorna o valor direto (suporte a dados legados)
  if (!storedValue.startsWith(PREFIX)) {
    return storedValue;
  }

  try {
    const parts = storedValue.slice(PREFIX.length).split(':');
    if (parts.length !== 3) {
      return null;
    }

    const [ivHex, authTagHex, ciphertextHex] = parts;
    const iv = Buffer.from(ivHex, 'hex');
    const authTag = Buffer.from(authTagHex, 'hex');

    const decipher = crypto.createDecipheriv(ALGORITHM, getDerivedKey(), iv);
    decipher.setAuthTag(authTag);

    let decrypted = decipher.update(ciphertextHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  } catch (error) {
    log.error('❌ [Encryption] Falha ao decifrar apiKey do modelo de IA (Integridade/AuthTag corrompida).');
    return null;
  }
}

/**
 * Mascara a chave de API para exibição segura em APIs REST (OWASP)
 */
export function maskApiKey(rawKey: string | null | undefined): string | null {
  if (!rawKey || typeof rawKey !== 'string') return null;
  const decrypted = decryptModelApiKey(rawKey) || rawKey;
  if (decrypted.length > 4) {
    return `••••••••${decrypted.slice(-4)}`;
  }
  return '••••••••';
}

/**
 * T48: Mascara credenciais e senhas de agentes em repouso sem expor nenhum caractere
 */
export function maskPassword(rawPassword: string | null | undefined): string | null {
  if (!rawPassword || typeof rawPassword !== 'string' || rawPassword.trim() === '') {
    return null;
  }
  return '••••••••';
}

/**
 * Verifica se um valor de senha ou chave corresponde apenas à máscara visual ('••••••••' ou '****'),
 * evitando que atualizações de formulário sobrescrevam o segredo real cifrado no banco.
 */
export function isMaskedSecret(value: string | null | undefined): boolean {
  if (!value || typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  return trimmed.includes('••••') || trimmed.includes('****') || /^[•*]+$/.test(trimmed);
}

// Aliases genéricos para blindagem de segredos e senhas de agentes (T48)
export const encryptSecret = encryptModelApiKey;
export const decryptSecret = decryptModelApiKey;
export const maskSecret = maskPassword;
