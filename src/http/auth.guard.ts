import { type CanActivate, type ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

const IS_PUBLIC = 'isPublic';

/** Marca uma rota como aberta (health checks, métricas). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/**
 * Ponto de extensão de autenticação (não implementado de propósito, ver ARCHITECTURE.md "Autenticação").
 *
 * Desenho previsto: os provedores obtêm um token num IdP externo (Keycloak/Zitadel, OAuth2 client
 * credentials). Este guard validaria o JWT contra o JWKS do IdP, mapearia o cliente para um providerId
 * e rejeitaria requisições cujo body.providerId fosse diferente do provedor autenticado.
 * Hoje ele deixa todas as requisições passarem.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [context.getHandler(), context.getClass()]);
    if (isPublic) return true;
    return true; // no-op: substituir por validação do JWT + checagem da identidade do provedor
  }
}
