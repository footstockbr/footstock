// ============================================================================
// FootStock — SSoT de pricing (FIX-12)
// Valores em CENTAVOS BRL (Int — PCI-DSS, NUNCA Float).
//
// Fonte autoritativa: valor efetivamente enviado a cobranca no checkout. Precos
// conforme a documentacao (manual-do-usuario.md, tabela de planos): CRAQUE
// R$19,90/mes e LENDA R$39,90/mes; anual com 25% de desconto (R$14,92/mes e
// R$29,92/mes, cobrados de uma vez: R$179,04 e R$359,04). Os precos de teste
// (R$1,00 / R$1,20, commit 0810054 de 2026-05-23) foram revertidos em 2026-11-22.
// Qualquer preco exibido no client e qualquer cobranca no backend devem DERIVAR
// deste modulo. Sem este alinhamento, "preco exibido != amountCents/100 cobrado"
// e o usuario seria enganado.
//
// Invariante: preco exibido == amountCents/100 cobrado.
// ============================================================================

import type { PlanType } from '@/lib/enums'

export type BillingPeriod = 'monthly' | 'yearly'

/**
 * SSoT: mapa imutavel plano -> periodo -> centavos.
 * `as const satisfies` garante imutabilidade em tipo E cobertura exaustiva de PlanType.
 */
export const PLAN_AMOUNTS_CENTS = {
  JOGADOR: { monthly: 0, yearly: 0 },
  CRAQUE: { monthly: 1990, yearly: 17904 }, // R$19,90/mes | R$179,04/ano (R$14,92/mes, -25%)
  LENDA: { monthly: 3990, yearly: 35904 }, // R$39,90/mes | R$359,04/ano (R$29,92/mes, -25%)
} as const satisfies Record<PlanType, Record<BillingPeriod, number>>

/** Planos pagos (excluem o gratuito JOGADOR). */
export type PaidPlanType = Exclude<PlanType, 'JOGADOR'>

/**
 * Acesso type-safe ao valor em centavos. Falha EXPLICITA em plano/periodo
 * inexistente — sem plano default invisivel, sem retorno silencioso.
 */
export function getPlanAmountCents(plan: PlanType, period: BillingPeriod): number {
  const byPeriod = PLAN_AMOUNTS_CENTS[plan]
  if (!byPeriod) {
    throw new Error(`PLAN_AMOUNTS_CENTS: plano desconhecido "${plan}"`)
  }
  const cents = byPeriod[period]
  if (typeof cents !== 'number') {
    throw new Error(`PLAN_AMOUNTS_CENTS: periodo desconhecido "${period}" para plano "${plan}"`)
  }
  return cents
}

/**
 * Formata centavos como moeda BRL (pt-BR). Falha para valores nao-finitos
 * para nunca renderizar `NaN`. O caller decide o fallback de UI quando o valor
 * for nulo/ausente — este helper jamais mascara erro exibindo "R$ 0,00".
 */
export function formatBRLFromCents(cents: number): string {
  if (!Number.isFinite(cents)) {
    throw new Error(`formatBRLFromCents: valor invalido "${cents}"`)
  }
  return new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: 'BRL',
  }).format(cents / 100)
}
