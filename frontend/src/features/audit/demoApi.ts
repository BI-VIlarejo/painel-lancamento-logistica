/**
 * Eventos demonstrativos da trilha de auditoria para uso exclusivo em `VITE_DEMO_MODE=true`.
 */

import type { AuditEventPage, AuditFilters } from "./types";

export const demoAuditApi = {
  async list(filters: AuditFilters = {}): Promise<AuditEventPage> {
    const limit = filters.limit ?? 50;
    const offset = filters.offset ?? 0;
    return { items: [], total: 0, limit, offset };
  },
};
