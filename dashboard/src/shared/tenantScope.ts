/**
 * Escopo mínimo do usuário autenticado exigido pelos services multi-tenant.
 * Os services recebem o escopo de forma obrigatória para que uma chamada nova
 * sem usuário falhe no typecheck e, em runtime, com 401 (fail-closed).
 */
export interface TenantScope {
  role: string;
  clientId?: string | null;
}

export function assertTenantScope<T extends TenantScope>(scope: T | null | undefined): asserts scope is T {
  if (!scope || !scope.role) {
    const error = new Error('UNAUTHENTICATED') as Error & { status: number; code: string };
    error.status = 401;
    error.code = 'UNAUTHENTICATED';
    throw error;
  }
}
