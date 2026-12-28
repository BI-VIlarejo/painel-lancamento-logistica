/**
 * Classificações e rótulos de domínio para Entregas (transporte próprio vs. terceirizado
 * e grupos de responsabilidade dos motivos de não entrega).
 */

export type DeliveryTransportType = "PROPRIA" | "TERCEIRIZADA";
export type NonDeliveryReasonGroup =
  | "TRANSPORTE_PROPRIO"
  | "TRANSPORTE_TERCEIRIZADO"
  | "LOJA"
  | "LOGISTICA";
export type OccurrenceSectorFilter = "LOGISTICA" | "TRANSPORTE" | "LOJAS";

export const deliveryTransportTypes: Array<{ value: DeliveryTransportType; label: string }> = [
  { value: "PROPRIA", label: "Entregas próprias" },
  { value: "TERCEIRIZADA", label: "Entregas terceirizadas" },
];

export const nonDeliveryReasonGroups: Array<{ value: NonDeliveryReasonGroup; label: string }> = [
  { value: "TRANSPORTE_PROPRIO", label: "Transporte próprio" },
  { value: "TRANSPORTE_TERCEIRIZADO", label: "Transporte terceirizado" },
  { value: "LOJA", label: "Loja" },
  { value: "LOGISTICA", label: "Logística" },
];

export const occurrenceSectorFilters: Array<{ value: OccurrenceSectorFilter; label: string }> = [
  { value: "LOGISTICA", label: "Logística" },
  { value: "TRANSPORTE", label: "Transporte" },
  { value: "LOJAS", label: "Lojas" },
];

export function deliveryTransportLabel(value: DeliveryTransportType | null | undefined): string {
  return deliveryTransportTypes.find((item) => item.value === value)?.label ?? "Sem classificação";
}

export function nonDeliveryReasonGroupLabel(value: NonDeliveryReasonGroup | null | undefined): string {
  return nonDeliveryReasonGroups.find((item) => item.value === value)?.label ?? "Grupo pendente";
}

export function occurrenceSectorLabel(value: OccurrenceSectorFilter | "" | null | undefined): string {
  return occurrenceSectorFilters.find((item) => item.value === value)?.label ?? "Todos os setores";
}

export function matchesOccurrenceSector(
  group: string | null | undefined,
  sector: OccurrenceSectorFilter | "" | null | undefined,
): boolean {
  if (!sector) return true;
  if (sector === "LOGISTICA") return group === "LOGISTICA";
  if (sector === "LOJAS") return group === "LOJA";
  return group === "TRANSPORTE_PROPRIO" || group === "TRANSPORTE_TERCEIRIZADO";
}
