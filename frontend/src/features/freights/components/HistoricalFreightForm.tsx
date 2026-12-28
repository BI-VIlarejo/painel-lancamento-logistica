/**
 * Formulário dedicado à edição corretiva de fretes históricos importados com campos
 * parciais, preservando rastreabilidade do recálculo tarifário.
 */

import { useAuth } from "../../../app/providers";
import { clearSessionDraft, readSessionDraft, writeSessionDraft } from "../../../shared/drafts/sessionDraft";
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { messageFromApiError } from "../../../shared/api/apiError";
import { cx } from "../../../shared/styles/classNames";
import commonStyles from "../../../shared/styles/common.module.css";
import { freightsApi } from "../api";
import { formatMoney, numericValue, resolvePauloCruzPrices } from "../format";
import type {
  FreightDeliverySummary,
  FreightResponse,
  FreightTariffOptions,
  FreightTruckType,
  HistoricalFreightEditDriverOption,
  HistoricalFreightEditInput,
} from "../types";
import formStyles from "./FreightForm.module.css";

type Props = {
  freight: FreightResponse;
  options: FreightTariffOptions;
  onUpdated: (freight: FreightResponse) => void;
  onCancel: () => void;
};

type Values = Record<Exclude<
  keyof HistoricalFreightEditInput,
  "id_motorista_selecionado" | "complementar_com_entregas" | "adicionais_jit"
>, string> & { adicionais_jit: string };

function importDetails(freight: FreightResponse): Record<string, unknown> {
  const source = freight.detalhe_calculo.importacao_planilha;
  return typeof source === "object" && source !== null
    ? source as Record<string, unknown>
    : {};
}

function sourceHasValue(source: Record<string, unknown>, field: string): boolean {
  const originals = source.valores_originais_planilha;
  if (typeof originals !== "object" || originals === null) return false;
  const value = (originals as Record<string, unknown>)[field];
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function registeredDriverId(freight: FreightResponse, source: Record<string, unknown>): string {
  const linkedId = freight.id_motorista_agregado ?? freight.id_motorista_transportadora;
  if (linkedId !== null) return String(linkedId);
  const sourceId = source.vinculo_responsavel_id_pessoa;
  return typeof sourceId === "number" ? String(sourceId) : "";
}

function normalizePersonName(value: string): string {
  return value.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/\s+/g, " ");
}

function jitRegionForZone(
  zoneCode: string | null | undefined,
  options: FreightTariffOptions,
): string | null {
  if (!zoneCode) return null;
  return options.zonas_just_in_time.find((region) =>
    region.subzonas.some((zone) => zone.codigo === zoneCode),
  )?.codigo ?? null;
}

function jitRegionForRoute(
  route: string | null | undefined,
  options: FreightTariffOptions,
): string | null {
  if (!route) return null;
  const normalizedRoute = normalizePersonName(route);
  return options.zonas_just_in_time.find((region) =>
    normalizePersonName(region.nome) === normalizedRoute,
  )?.codigo ?? null;
}

function inferJustInTimeZone(cities: string[], options: FreightTariffOptions): string | null {
  const normalizedCities = new Set(cities.map(normalizePersonName));
  const matchingZones = options.zonas_just_in_time
    .flatMap((region) => region.subzonas)
    .filter((zone) => zone.areas.split(",").some((area) => normalizedCities.has(normalizePersonName(area))))
    .map((zone) => zone.codigo);
  const uniqueMatches = [...new Set(matchingZones)];
  return uniqueMatches.length === 1 ? uniqueMatches[0] : null;
}

function matchesSourceName(candidate: string, sourceName: string): boolean {
  const normalizedCandidate = normalizePersonName(candidate);
  const normalizedSource = normalizePersonName(sourceName);
  if (normalizedCandidate === normalizedSource) return true;
  const components = normalizedCandidate.split(/\s*(?:\/|,|\||\+)\s*|\s+E\s+/).filter(Boolean);
  return components.includes(normalizedSource);
}

function sourceNumber(
  source: Record<string, unknown>,
  field: string,
  originalField: string,
): string {
  const editKey = `${field}_editado`;
  const currentEdit = source[editKey];
  if (
    Object.hasOwn(source, editKey)
    && (typeof currentEdit === "string" || typeof currentEdit === "number")
  ) {
    return String(currentEdit);
  }
  const sourceValue = source[originalField];
  if (typeof sourceValue === "string" || typeof sourceValue === "number") {
    return String(sourceValue);
  }
  const originals = source.valores_originais_planilha;
  if (typeof originals === "object" && originals !== null) {
    const value = (originals as Record<string, unknown>)[field];
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return "";
}

function supportVehiclePrice(
  value: string,
  options: FreightTariffOptions,
  serviceDate: string,
): number {
  const prices = resolvePauloCruzPrices(options, serviceDate);
  if (value === "SAVEIRO") return prices.SAVEIRO;
  if (value === "KIA_BONGO") return prices.KIA_BONGO;
  return 0;
}

function pauloCruzTruckPrice(
  value: string,
  options: FreightTariffOptions,
  serviceDate: string,
): number | null {
  const prices = resolvePauloCruzPrices(options, serviceDate);
  if (value === "SAVEIRO") return prices.SAVEIRO;
  if (value === "KIA_BONGO") return prices.KIA_BONGO;
  if (value === "CAMINHAO_3_4") return prices.CAMINHAO_3_4;
  if (value === "CAMINHAO_TOCO") return prices.CAMINHAO_TOCO;
  return null;
}

function appliedSupportPriceFromFreight(freight: FreightResponse): number {
  const raw = freight.detalhe_calculo.valor_carro_apoio;
  if (typeof raw !== "string" && typeof raw !== "number") return 0;
  return numericValue(raw) ?? 0;
}

function sourceOriginalValue(source: Record<string, unknown>, field: string): string | null {
  const originals = source.valores_originais_planilha;
  if (typeof originals !== "object" || originals === null) return null;
  const value = (originals as Record<string, unknown>)[field];
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text || null;
}

function percentForInput(freight: FreightResponse, source: Record<string, unknown>): string {
  const ratio = numericValue(freight.percentual_frete)
    ?? numericValue(source.percentual_frete_importado as string | number | null | undefined);
  return ratio === null ? "" : String(Number((ratio * 100).toFixed(4)));
}

function valuesFromFreight(freight: FreightResponse): Values {
  const source = importDetails(freight);
  const rawDamageValue = sourceHasValue(source, "valor_avaria");
  return {
    data_servico: freight.data_servico,
    nome_transportador: freight.nome_motorista_transportadora ?? freight.nome_transportador ?? "",
    rota_cidade: freight.rota_cidade ?? "",
    km_inicial: freight.km_inicial === null
      ? sourceNumber(source, "km_inicial", "km_inicial_planilha")
      : String(freight.km_inicial),
    km_final: freight.km_final === null
      ? sourceNumber(source, "km_final", "km_final_planilha")
      : String(freight.km_final),
    km_rodado: freight.km_rodado === null
      ? sourceNumber(source, "km_rodado", "km_rodado_planilha")
      : String(freight.km_rodado),
    quantidade_entregas: freight.quantidade_entregas === null ? "" : String(freight.quantidade_entregas),
    peso_kg: freight.peso_kg === null ? "" : String(freight.peso_kg),
    valor_nota: freight.valor_nota === null ? "" : String(freight.valor_nota),
    valor_frete_bruto: freight.valor_frete_bruto === null ? "" : String(freight.valor_frete_bruto),
    valor_frete_pago: freight.valor_frete_pago === null ? "" : String(freight.valor_frete_pago),
    percentual_frete: percentForInput(freight, source),
    codigo_zona_jit: freight.codigo_zona_jit ?? "",
    adicionais_jit: freight.adicionais_jit.join(","),
    tipo_caminhao: freight.tipo_caminhao ?? "",
    carro_apoio: freight.carro_apoio ?? "",
    nome_cliente: freight.nome_cliente ?? "",
    codigo_cliente: freight.codigo_cliente ?? "",
    observacao: freight.observacao ?? "",
    valor_avaria: rawDamageValue || numericValue(freight.valor_avaria) !== 0
      ? String(freight.valor_avaria)
      : "",
  };
}

function optionalNumber(value: string, label: string, maxDecimals?: number): number | null {
  if (!value.trim()) return null;
  const parsed = numericValue(value);
  if (parsed === null) throw new Error(`${label}: informe um número válido.`);
  return maxDecimals === undefined ? parsed : Number(parsed.toFixed(maxDecimals));
}

function optionalNonNegativeNumber(value: string, label: string, maxDecimals?: number): number | null {
  const parsed = optionalNumber(value, label, maxDecimals);
  if (parsed !== null && parsed < 0) {
    throw new Error(`${label}: informe um valor igual ou maior que zero.`);
  }
  return parsed;
}

function optionalInteger(value: string, label: string): number | null {
  if (!value.trim()) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${label}: informe um número inteiro igual ou maior que zero.`);
  }
  return parsed;
}

function makePayload(
  values: Values,
  freight: FreightResponse,
  selectedDriverId: string,
  selectedDriverName: string | undefined,
  complementarComEntregas: boolean,
): HistoricalFreightEditInput {
  if (!values.data_servico) throw new Error("Informe a data do serviço.");
  const carrierFreight = freight.tipo_transporte === "TRANSPORTADORA";
  const kmInitial = carrierFreight ? null : optionalNonNegativeNumber(values.km_inicial, "KM inicial", 3);
  const kmFinal = carrierFreight ? null : optionalNonNegativeNumber(values.km_final, "KM final", 3);
  const enteredDistance = carrierFreight ? null : optionalNonNegativeNumber(values.km_rodado, "KM rodado", 3);
  const kmDriven = kmInitial !== null && kmFinal !== null
    ? Number((kmFinal - kmInitial).toFixed(3))
    : enteredDistance;
  if (kmDriven !== null && kmDriven < 0) {
    throw new Error("KM final deve ser igual ou maior que KM inicial.");
  }
  const percentage = optionalNumber(values.percentual_frete, "Percentual do frete");
  if (percentage !== null && percentage < 0) {
    throw new Error("O percentual do frete deve ser igual ou maior que zero.");
  }
  const normalizedRatio = percentage === null ? null : Number((percentage / 100).toFixed(6));
  if (normalizedRatio !== null && normalizedRatio >= 10_000) {
    throw new Error("Percentual do frete excede o limite permitido.");
  }
  return {
    data_servico: values.data_servico,
    id_motorista_selecionado: selectedDriverId ? Number(selectedDriverId) : null,
    complementar_com_entregas: complementarComEntregas,
    nome_transportador: selectedDriverName ?? (values.nome_transportador.trim() || null),
    rota_cidade: values.rota_cidade.trim() || null,
    km_inicial: kmInitial,
    km_final: kmFinal,
    km_rodado: kmDriven,
    quantidade_entregas: optionalInteger(values.quantidade_entregas, "Entregas"),
    peso_kg: optionalNonNegativeNumber(values.peso_kg, "Peso", 3),
    valor_nota: optionalNonNegativeNumber(values.valor_nota, "Valor da nota", 2),
    valor_frete_bruto: optionalNonNegativeNumber(values.valor_frete_bruto, "Frete bruto", 2),
    valor_frete_pago: optionalNumber(values.valor_frete_pago, "Total líquido", 2),
    percentual_frete: normalizedRatio === null ? null : normalizedRatio.toFixed(6),
    codigo_zona_jit: values.codigo_zona_jit.trim() || null,
    adicionais_jit: values.adicionais_jit
      ? values.adicionais_jit.split(",").filter(Boolean)
      : [],
    tipo_caminhao: values.tipo_caminhao ? values.tipo_caminhao as FreightTruckType : null,
    carro_apoio: values.carro_apoio === "SAVEIRO" || values.carro_apoio === "KIA_BONGO"
      ? values.carro_apoio
      : null,
    nome_cliente: values.nome_cliente.trim() || null,
    codigo_cliente: values.codigo_cliente.trim() || null,
    observacao: values.observacao.trim() || null,
    valor_avaria: optionalNonNegativeNumber(values.valor_avaria, "Valor da avaria", 2) ?? 0,
  };
}

/** Edição de dados importados que conserva os valores históricos e audita as alterações. */
export function HistoricalFreightForm({ freight, options, onUpdated, onCancel }: Props) {
  const { user } = useAuth();
  const draftKey = `lancamento-logistica:draft:historical-freight:${user?.id_usuario}:${freight.codigo_frete}`;
  const [restored] = useState(() => readSessionDraft<{ values: Values; selectedDriverId: string; deliveryApplied: boolean; appliedDeliveryValues: Partial<Record<keyof Values, string>>; idempotency: { signature: string; key: string } | null }>(draftKey));
  const [values, setValues] = useState(() => {
    const defaults = valuesFromFreight(freight);
    const merged = restored?.values ? { ...defaults, ...restored.values } : defaults;
    const allowedZoneCodes = new Set(options.zonas_just_in_time.flatMap((region) =>
      region.subzonas.map((zone) => zone.codigo),
    ));
    const current = merged.codigo_zona_jit && !allowedZoneCodes.has(merged.codigo_zona_jit)
      ? { ...merged, codigo_zona_jit: "" }
      : merged;
    if (freight.codigo_fonte_tarifa === "PAULO_CRUZ") {
      const targetSupport = supportVehiclePrice(current.carro_apoio, options, current.data_servico);
      const appliedSupport = appliedSupportPriceFromFreight(freight);
      const currentGross = numericValue(current.valor_frete_bruto);
      const savedGross = numericValue(freight.valor_frete_bruto);
      if (
        targetSupport !== appliedSupport
        && currentGross !== null
        && savedGross !== null
        && currentGross === savedGross
      ) {
        const nextGross = Math.max(0, Number((currentGross + (targetSupport - appliedSupport)).toFixed(2)));
        const damage = numericValue(current.valor_avaria) ?? 0;
        return {
          ...current,
          valor_frete_bruto: nextGross.toFixed(2),
          valor_frete_pago: Number((nextGross - damage).toFixed(2)).toFixed(2),
          percentual_frete: "",
        };
      }
    }
    return current;
  });
  const [jitRegionCode, setJitRegionCode] = useState(() => {
    const zoneCode = restored?.values?.codigo_zona_jit ?? freight.codigo_zona_jit;
    const route = restored?.values?.rota_cidade ?? freight.rota_cidade;
    return jitRegionForZone(zoneCode, options) ?? jitRegionForRoute(route, options) ?? "";
  });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editDrivers, setEditDrivers] = useState<HistoricalFreightEditDriverOption[]>([]);
  const [driversLoading, setDriversLoading] = useState(true);
  const [driversError, setDriversError] = useState("");
  const source = importDetails(freight);
  const originalSheetName = typeof source.transportador_planilha === "string"
    ? source.transportador_planilha
    : "";
  const [selectedDriverId, setSelectedDriverId] = useState(() => restored?.selectedDriverId ?? registeredDriverId(freight, source));
  const [deliverySummary, setDeliverySummary] = useState<FreightDeliverySummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState("");
  const [deliveryApplied, setDeliveryApplied] = useState(restored?.deliveryApplied ?? false);
  const [appliedDeliveryValues, setAppliedDeliveryValues] = useState<Partial<Record<keyof Values, string>>>(restored?.appliedDeliveryValues ?? {});
  const driverSelectionTouched = useRef(Boolean(restored));
  const idempotency = useRef<{ signature: string; key: string } | null>(restored?.idempotency ?? null);

  useEffect(() => {
    writeSessionDraft(draftKey, { values, selectedDriverId, deliveryApplied, appliedDeliveryValues, idempotency: idempotency.current });
  }, [draftKey, values, selectedDriverId, deliveryApplied, appliedDeliveryValues]);

  useEffect(() => {
    const serviceDate = values.data_servico || freight.data_servico;
    let active = true;
    setDriversLoading(true);
    setDriversError("");
    void freightsApi.historicalEditDrivers(serviceDate)
      .then((options) => {
        if (active) setEditDrivers(options);
      })
      .catch((loadError: unknown) => {
        if (active) setDriversError(messageFromApiError(loadError));
      })
      .finally(() => {
        if (active) setDriversLoading(false);
      });
    return () => { active = false; };
  }, [values.data_servico, freight.data_servico]);

  useEffect(() => {
    if (driversLoading || selectedDriverId || driverSelectionTouched.current) return;
    if (!originalSheetName.trim()) return;
    const isVitor = normalizePersonName(originalSheetName) === "VITOR";
    const candidatesByName = editDrivers.filter((driver) =>
      matchesSourceName(driver.nome_motorista, originalSheetName)
      || (isVitor
        && normalizePersonName(driver.nome_motorista) === "VICTOR TRANSPORTADORA NITEROI"
        && driver.codigo_transportadora === "PAULO_CRUZ"),
    );
    const candidates = isVitor
      ? candidatesByName.filter((driver) => driver.codigo_transportadora === "PAULO_CRUZ"
        && normalizePersonName(driver.nome_motorista) === "VICTOR TRANSPORTADORA NITEROI")
      : freight.codigo_fonte_tarifa === "PAULO_CRUZ"
      || freight.codigo_fonte_tarifa === "JUST_IN_TIME"
      ? candidatesByName.filter((driver) => driver.codigo_transportadora === freight.codigo_fonte_tarifa)
      : freight.codigo_fonte_tarifa === "AGREGADOS_CD"
        ? candidatesByName.filter((driver) => driver.tipo_transporte === "AGREGADO")
        : candidatesByName;
    if (candidates.length === 1) {
      setSelectedDriverId(String(candidates[0].id_motorista));
      setValues((current) => ({ ...current, nome_transportador: candidates[0].nome_motorista }));
    }
  }, [driversLoading, editDrivers, selectedDriverId, originalSheetName, freight.codigo_fonte_tarifa]);

  useEffect(() => {
    if (driversLoading || !selectedDriverId) return;
    if (editDrivers.some((driver) => String(driver.id_motorista) === selectedDriverId)) return;
    setSelectedDriverId("");
    setValues((current) => ({
      ...current,
      nome_transportador: originalSheetName || current.nome_transportador,
    }));
  }, [driversLoading, editDrivers, selectedDriverId, originalSheetName]);

  useEffect(() => {
    const serviceDate = values.data_servico || freight.data_servico;
    const driverId = Number(selectedDriverId);
    if (!Number.isInteger(driverId) || driverId < 1) {
      setDeliverySummary(null);
      setSummaryError("");
      return;
    }
    let active = true;
    setDeliverySummary(null);
    setSummaryLoading(true);
    setSummaryError("");
    void freightsApi.deliverySummary(serviceDate, driverId)
      .then((summary) => { if (active) setDeliverySummary(summary); })
      .catch((loadError: unknown) => { if (active) setSummaryError(messageFromApiError(loadError)); })
      .finally(() => { if (active) setSummaryLoading(false); });
    return () => { active = false; };
  }, [values.data_servico, freight.data_servico, selectedDriverId]);

  useEffect(() => {
    if (freight.codigo_fonte_tarifa !== "JUST_IN_TIME" || jitRegionCode) return;
    const routeRegion = jitRegionForRoute(values.rota_cidade, options);
    if (routeRegion) setJitRegionCode(routeRegion);
  }, [freight.codigo_fonte_tarifa, jitRegionCode, options, values.rota_cidade]);

  useEffect(() => {
    if (
      freight.codigo_fonte_tarifa !== "JUST_IN_TIME"
      || values.codigo_zona_jit
      || !deliverySummary
    ) return;
    const inferredZone = inferJustInTimeZone(deliverySummary.cidades, options);
    if (inferredZone) {
      const inferredRegion = jitRegionForZone(inferredZone, options);
      if (inferredRegion) setJitRegionCode(inferredRegion);
      setValues((current) => current.codigo_zona_jit
        ? current
        : { ...current, codigo_zona_jit: inferredZone });
    }
  }, [freight.codigo_fonte_tarifa, deliverySummary, options, values.codigo_zona_jit]);

  function update<K extends keyof Values>(key: K, value: Values[K]) {
    setValues((current) => {
      const next: Values = { ...current, [key]: value };
      if (key === "tipo_caminhao" && freight.codigo_fonte_tarifa === "PAULO_CRUZ") {
        const truckPrice = pauloCruzTruckPrice(value, options, next.data_servico);
        if (truckPrice !== null) {
          const nextGross = Number((truckPrice + supportVehiclePrice(next.carro_apoio, options, next.data_servico)).toFixed(2));
          const damage = numericValue(current.valor_avaria) ?? 0;
          next.valor_frete_bruto = nextGross.toFixed(2);
          next.valor_frete_pago = Number((nextGross - damage).toFixed(2)).toFixed(2);
          next.percentual_frete = "";
        }
      } else if (key === "carro_apoio" && freight.codigo_fonte_tarifa === "PAULO_CRUZ") {
        const truckPrice = pauloCruzTruckPrice(next.tipo_caminhao, options, next.data_servico);
        const currentGross = numericValue(current.valor_frete_bruto);
        const oldExpectedGross = truckPrice === null ? null : truckPrice + supportVehiclePrice(current.carro_apoio, options, current.data_servico);
        if (truckPrice !== null && (currentGross === null || currentGross === oldExpectedGross)) {
          const nextGross = Number((truckPrice + supportVehiclePrice(value, options, next.data_servico)).toFixed(2));
          const damage = numericValue(current.valor_avaria) ?? 0;
          next.valor_frete_bruto = nextGross.toFixed(2);
          next.valor_frete_pago = Number((nextGross - damage).toFixed(2)).toFixed(2);
          next.percentual_frete = "";
        } else if (currentGross !== null) {
          const delta = supportVehiclePrice(value, options, next.data_servico) - supportVehiclePrice(current.carro_apoio, options, current.data_servico);
          const nextGross = Math.max(0, Number((currentGross + delta).toFixed(2)));
          const damage = numericValue(current.valor_avaria) ?? 0;
          next.valor_frete_bruto = nextGross.toFixed(2);
          next.valor_frete_pago = Number((nextGross - damage).toFixed(2)).toFixed(2);
          next.percentual_frete = "";
        }
      } else if (key === "valor_frete_bruto" || key === "valor_avaria") {
        const nextGross = numericValue(next.valor_frete_bruto);
        const nextDamage = numericValue(next.valor_avaria) ?? 0;
        next.valor_frete_pago = nextGross === null
          ? ""
          : Number((nextGross - nextDamage).toFixed(2)).toFixed(2);
        if (key === "valor_frete_bruto") {
          next.percentual_frete = "";
        }
      } else if (key === "valor_nota") {
        next.percentual_frete = "";
      } else if (key === "km_inicial" || key === "km_final") {
        const kmInitial = numericValue(next.km_inicial);
        const kmFinal = numericValue(next.km_final);
        if (kmInitial !== null && kmFinal !== null && kmFinal >= kmInitial) {
          next.km_rodado = String(Number((kmFinal - kmInitial).toFixed(3)));
        }
      }
      return next;
    });
    if (key in appliedDeliveryValues && appliedDeliveryValues[key] !== value) {
      setAppliedDeliveryValues((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
    }
    setError("");
  }

  function changeDriver(driverId: string) {
    driverSelectionTouched.current = true;
    setValues((current) => {
      const next = { ...current };
      for (const [key, appliedValue] of Object.entries(appliedDeliveryValues) as [keyof Values, string][]) {
        if (next[key] === appliedValue) next[key] = "";
      }
      const selected = editDrivers.find((driver) => String(driver.id_motorista) === driverId);
      const originalName = source.transportador_planilha;
      next.nome_transportador = selected?.nome_motorista
        ?? (typeof originalName === "string" ? originalName : current.nome_transportador);
      return next;
    });
    setSelectedDriverId(driverId);
    setAppliedDeliveryValues({});
    setDeliveryApplied(false);
    setError("");
  }

  function fillMissingFromDeliveries() {
    if (!deliverySummary || deliverySummary.quantidade_registros === 0) return;
    const valuesToApply: Partial<Record<keyof Values, string>> = {};
    const blankInSheet = (field: string) => !sourceHasValue(source, field);
    if (
      blankInSheet("rota_cidade")
      && freight.rota_cidade === null
      && !values.rota_cidade.trim()
      && deliverySummary.rota_cidade
    ) valuesToApply.rota_cidade = deliverySummary.rota_cidade;
    if (
      blankInSheet("quantidade_entregas")
      && freight.quantidade_entregas === null
      && !values.quantidade_entregas.trim()
    ) valuesToApply.quantidade_entregas = String(deliverySummary.quantidade_entregas);
    if (
      blankInSheet("peso_kg")
      && freight.peso_kg === null
      && !values.peso_kg.trim()
      && deliverySummary.peso_total_kg !== null
    ) valuesToApply.peso_kg = String(deliverySummary.peso_total_kg);
    setValues((current) => ({ ...current, ...valuesToApply }));
    setAppliedDeliveryValues(valuesToApply);
    setDeliveryApplied(true);
    setError("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    let payload: HistoricalFreightEditInput;
    try {
      const selectedDriver = editDrivers.find(
        (driver) => String(driver.id_motorista) === selectedDriverId,
      );
      payload = makePayload(
        values,
        freight,
        selectedDriverId,
        selectedDriver?.nome_motorista,
        deliveryApplied,
      );
    } catch (validationError) {
      setError(validationError instanceof Error ? validationError.message : "Confira os valores informados.");
      return;
    }
    setBusy(true);
    try {
      const signature = JSON.stringify(payload);
      const requestKey = idempotency.current?.signature === signature
        ? idempotency.current.key
        : crypto.randomUUID();
      idempotency.current = { signature, key: requestKey };
      writeSessionDraft(draftKey, { values, selectedDriverId, deliveryApplied, appliedDeliveryValues, idempotency: idempotency.current });
      const updated = await freightsApi.updateHistorical(
        String(freight.codigo_frete),
        payload,
        requestKey,
      );
      idempotency.current = null;
      clearSessionDraft(draftKey);
      onUpdated(updated);
    } catch (saveError: unknown) {
      setError(messageFromApiError(saveError));
    } finally {
      setBusy(false);
    }
  }

  const field = (
    key: keyof Values,
    label: string,
    type = "text",
    hint?: string,
    inputMode?: "decimal" | "numeric",
    readOnly = false,
  ) => (
    <label className={cx(formStyles, "field")}>
      {label}
      <input
        type={type}
        inputMode={inputMode}
        value={values[key]}
        onChange={(event) => update(key, event.target.value)}
        readOnly={readOnly}
        disabled={busy || (readOnly && type === "date")}
      />
      {hint && <small>{hint}</small>}
    </label>
  );
  const inferredZoneCode = freight.codigo_fonte_tarifa === "JUST_IN_TIME" && deliverySummary
    ? inferJustInTimeZone(deliverySummary.cidades, options)
    : null;
  const inferredZoneName = inferredZoneCode
    && values.codigo_zona_jit === inferredZoneCode
    ? options.zonas_just_in_time.flatMap((region) => region.subzonas)
      .find((zone) => zone.codigo === inferredZoneCode)?.nome
    : undefined;
  const selectedJitRegion = options.zonas_just_in_time.find((region) => region.codigo === jitRegionCode);
  const selectedJitZone = selectedJitRegion?.subzonas.find((zone) => zone.codigo === values.codigo_zona_jit);
  const routeJitRegionCode = jitRegionForRoute(values.rota_cidade, options);
  const routeJitRegionName = options.zonas_just_in_time.find((region) => region.codigo === routeJitRegionCode)?.nome;
  const deliveryIncludesNiteroi = deliverySummary?.cidades.some((city) => normalizePersonName(city) === "NITEROI") ?? false;
  const selectedAdditions = values.adicionais_jit.split(",").filter(Boolean);

  return (
    <form className={cx(formStyles, "freight-form")} onSubmit={(event) => void submit(event)}>
      <div className={cx(formStyles, "form-card")}>
        <div className={cx(formStyles, "form-section-heading")}>
          <div><span className={cx(formStyles, "step-number")}>01</span><div><p>IDENTIFICAÇÃO</p><h2>Serviço e responsável</h2></div></div>
        </div>
        <p className={cx(formStyles, "section-help")}>
          A data veio da planilha. Selecione o motorista cadastrado para conferir as Entregas confirmadas nessa data.
        </p>
        <div className={cx(formStyles, "field-grid", "field-grid-two")}>
          {field(
            "data_servico",
            "Data do serviço",
            "date",
            sourceOriginalValue(source, "data_servico")
              ? `Original na planilha: ${sourceOriginalValue(source, "data_servico")}. Alterações ficam registradas na auditoria.`
              : "Data do serviço do frete.",
          )}
          <label className={cx(formStyles, "field")}>
            Motorista cadastrado
            <select
              value={selectedDriverId}
              onChange={(event) => changeDriver(event.target.value)}
              disabled={busy || driversLoading || Boolean(driversError)}
            >
              <option value="">Usar identificação da planilha · tentar vínculo automático</option>
              {editDrivers.map((driver) => (
                <option key={driver.id_motorista} value={driver.id_motorista}>
                  {driver.nome_motorista}{driver.nome_transportadora ? ` · ${driver.nome_transportadora}` : " · Agregado"}
                </option>
              ))}
            </select>
            {driversLoading && <small>Carregando motoristas vigentes nesta data…</small>}
            {driversError && <small role="alert">{driversError}</small>}
            {!driversLoading && !driversError && editDrivers.length === 0 && <small>Nenhum motorista cadastrado e vigente nesta data.</small>}
            {originalSheetName && <small>Identificação original: {originalSheetName}</small>}
          </label>
          {field(
            "rota_cidade",
            "Rota / cidade",
            "text",
            sourceOriginalValue(source, "rota_cidade")
              ? `Original na planilha: ${sourceOriginalValue(source, "rota_cidade")}. Editável com auditoria.`
              : "Pode ser preenchida manualmente ou pelas Entregas.",
          )}
        </div>
        {selectedDriverId && <section className={cx(formStyles, "delivery-match-panel")} aria-label="Entregas do motorista e data">
          <div className={cx(formStyles, "delivery-match-heading")}>
            <div><p>COMPARAÇÃO COM ENTREGAS</p><h3>Motorista e data selecionados</h3></div>
            <span>{summaryLoading ? "Buscando…" : deliverySummary ? `${deliverySummary.quantidade_registros} registros` : "Aguardando consulta"}</span>
          </div>
          {summaryError ? <p className={cx(formStyles, "delivery-match-message")} role="alert">{summaryError}</p> : deliverySummary ? (
            <>
              <div className={cx(formStyles, "delivery-match-stats")}>
                <div><small>Rota encontrada</small><strong>{deliverySummary.rota_cidade || "—"}</strong></div>
                <div><small>Entregas realizadas</small><strong>{deliverySummary.quantidade_entregas}</strong></div>
                <div><small>Peso total</small><strong>{deliverySummary.peso_total_kg === null ? "Não informado" : `${deliverySummary.peso_total_kg} kg`}</strong></div>
                <div><small>Avarias registradas</small><strong>{deliverySummary.quantidade_avarias} ocorrências</strong></div>
              </div>
              {freight.codigo_fonte_tarifa === "JUST_IN_TIME"
                && values.quantidade_entregas.trim()
                && Number(values.quantidade_entregas) !== deliverySummary.quantidade_entregas
                && <p className={cx(formStyles, "delivery-match-message")}>
                  A planilha informa {values.quantidade_entregas} entregas e o registro de Entregas soma {deliverySummary.quantidade_entregas}. Essa diferença fica para conferência; a quantidade de entregas não altera a tarifa JUST IN TIME.
                </p>}
              <p className={cx(formStyles, "delivery-match-message")}>
                A ação abaixo só completa rota, entregas e peso que estejam vazios. Os valores já informados na planilha ficam bloqueados. As Entregas não fornecem KM, valor da nota, frete ou valor em R$ das avarias.
              </p>
              {deliverySummary.quantidade_registros === 0 && <p className={cx(formStyles, "delivery-match-message")}>Não há Entregas confirmadas para esse motorista nesta data.</p>}
              <button
                className={cx(commonStyles, "button button-secondary", formStyles, "small-action")}
                type="button"
                onClick={fillMissingFromDeliveries}
                disabled={busy || summaryLoading || deliverySummary.quantidade_registros === 0}
              >
                Preencher somente os campos vazios
              </button>
            </>
          ) : <p className={cx(formStyles, "delivery-match-message")}>Selecione um motorista cadastrado para consultar as Entregas desta data.</p>}
        </section>}
      </div>

      <div className={cx(formStyles, "form-card")}>
        <div className={cx(formStyles, "form-section-heading")}>
          <div><span className={cx(formStyles, "step-number")}>02</span><div><p>DADOS ORIGINAIS</p><h2>Operação e valores</h2></div></div>
        </div>
        <p className={cx(formStyles, "section-help")}>
          {freight.codigo_fonte_tarifa === "AGREGADOS_CD"
            ? freight.valor_frete_bruto !== null
              ? "O frete bruto histórico será preservado. KM ausente fica como aviso e não bloqueia o pagamento; rota, peso, nota e KM só são necessários para recalcular um bruto ausente."
              : "Para calcular o bruto de Agregados CD, preencha rota, peso, valor da nota e KM rodado. Entregas e quantidade de avarias não entram na fórmula da tarifa."
            : freight.codigo_fonte_tarifa === "JUST_IN_TIME"
              ? "JUST IN TIME não usa KM. Se o bruto estiver ausente, informe zona e peso; adicional é opcional. O valor líquido histórico, quando preenchido, basta para o pagamento."
              : "Paulo Cruz não usa KM, rota nem peso para calcular a tarifa. Se o bruto estiver ausente, informe o tipo de caminhão; carro de apoio é opcional. O valor líquido histórico, quando preenchido, basta para o pagamento."}
        </p>
        <div className={cx(formStyles, "field-grid", "field-grid-two")}>
          {field("quantidade_entregas", "Entregas", "text", sourceOriginalValue(source, "quantidade_entregas") ? `Original na planilha: ${sourceOriginalValue(source, "quantidade_entregas")}.` : "Ausente na planilha; pode ser completado manualmente ou pelas Entregas.", "numeric")}
          {field("peso_kg", "Peso (kg)", "text", sourceOriginalValue(source, "peso_kg") ? `Original na planilha: ${sourceOriginalValue(source, "peso_kg")}.` : "Ausente na planilha; pode ser completado manualmente ou pelas Entregas.", "decimal")}
          {freight.tipo_transporte === "AGREGADO" && <>
            {field("km_inicial", "KM inicial", "text", sourceOriginalValue(source, "km_inicial") ? `Original na planilha: ${sourceOriginalValue(source, "km_inicial")}.` : undefined, "decimal")}
            {field("km_final", "KM final", "text", sourceOriginalValue(source, "km_final") ? `Original na planilha: ${sourceOriginalValue(source, "km_final")}.` : undefined, "decimal")}
            {field("km_rodado", "KM rodado", "text", sourceOriginalValue(source, "km_rodado") ? `Original na planilha: ${sourceOriginalValue(source, "km_rodado")}.` : "Calculado automaticamente quando KM inicial e final estiverem preenchidos.", "decimal")}
          </>}
          {field("valor_nota", "Valor da nota (R$)", "text", sourceOriginalValue(source, "valor_nota") ? `Original na planilha: ${sourceOriginalValue(source, "valor_nota")}.` : undefined, "decimal")}
          {freight.codigo_fonte_tarifa === "JUST_IN_TIME" && <>
            <label className={cx(formStyles, "field")}>Região JUST IN TIME
              <select value={jitRegionCode} onChange={(event) => {
                const nextRegionCode = event.target.value;
                setJitRegionCode(nextRegionCode);
                const nextRegion = options.zonas_just_in_time.find((region) => region.codigo === nextRegionCode);
                if (!nextRegion?.subzonas.some((zone) => zone.codigo === values.codigo_zona_jit)) {
                  update("codigo_zona_jit", "");
                } else {
                  setError("");
                }
              }} disabled={busy}>
                <option value="">Selecione a região</option>
                {options.zonas_just_in_time.map((region) => <option key={region.codigo} value={region.codigo}>{region.nome}</option>)}
              </select>
              <small>{routeJitRegionName
                ? `A rota “${values.rota_cidade}” corresponde à região ${routeJitRegionName}. Confirme a área atendida para calcular o valor.`
                : "Selecione a região e confirme a área atendida. KM não se aplica."}</small>
            </label>
            <label className={cx(formStyles, "field")}>Área tarifária
              <select value={selectedJitZone ? values.codigo_zona_jit : ""} onChange={(event) => update("codigo_zona_jit", event.target.value)} disabled={busy || !selectedJitRegion}>
                <option value="">{selectedJitRegion ? "Selecione a área tarifária" : "Selecione primeiro a região"}</option>
                {selectedJitRegion?.subzonas.map((zone) => <option key={zone.codigo} value={zone.codigo}>{zone.nome}</option>)}
              </select>
              <small>{inferredZoneName
                ? `Área ${inferredZoneName} sugerida pelas Entregas. O bruto será calculado ao salvar.`
                : deliveryIncludesNiteroi
                  ? "Niterói corresponde à operação Paulo Cruz e não será usada para escolher a área JIT. Confirme a área do Rio de Janeiro para este frete."
                  : selectedJitRegion
                    ? "A tarifa varia entre as áreas desta região; confirme a área do serviço antes de calcular."
                    : "A área é necessária para calcular o bruto pela tarifa JUST IN TIME."}</small>
            </label>
            <fieldset className={cx(formStyles, "jit-additions-card")}>
              <legend>Adicionais JUST IN TIME (opcional)</legend>
              <p className={cx(formStyles, "checkbox-help")}>Marque os adicionais que se aplicam a este frete.</p>
              <div className={cx(formStyles, "checkbox-list")}>
                {options.adicionais_just_in_time.map((addition) => {
                  const checked = selectedAdditions.includes(addition.codigo);
                  return <label className={cx(formStyles, `checkbox-option${checked ? " checkbox-option-selected" : ""}`)} key={addition.codigo}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={(event) => {
                        const next = event.target.checked
                          ? [...new Set([...selectedAdditions, addition.codigo])]
                          : selectedAdditions.filter((code) => code !== addition.codigo);
                        update("adicionais_jit", next.join(","));
                      }}
                    />
                    <span>{addition.nome}</span>
                  </label>;
                })}
              </div>
              {selectedAdditions.length > 1 && <small className={cx(formStyles, "jit-review-note")}>Mais de um adicional exige conferência antes do cálculo.</small>}
            </fieldset>
          </>}
          {freight.codigo_fonte_tarifa === "PAULO_CRUZ" && <>
            <label className={cx(formStyles, "field")}>Tipo de caminhão
              <select value={values.tipo_caminhao} onChange={(event) => update("tipo_caminhao", event.target.value)} disabled={busy}>
                <option value="">Selecione o caminhão tarifado</option>
                {options.tipos_caminhao_paulo_cruz.map((truck) => <option key={truck.codigo} value={truck.codigo}>{truck.nome}</option>)}
              </select>
              <small>Opcional quando o frete bruto já estiver informado; obrigatório apenas para calcular um bruto em branco pela tabela.</small>
            </label>
            <label className={cx(formStyles, "field")}>Carro de apoio (opcional)
              <select value={values.carro_apoio} onChange={(event) => update("carro_apoio", event.target.value)} disabled={busy}>
                <option value="">Sem carro de apoio</option>
                <option value="SAVEIRO">{`Saveiro · adicional de ${formatMoney(supportVehiclePrice("SAVEIRO", options, values.data_servico))}`}</option>
                <option value="KIA_BONGO">{`Bongo · adicional de ${formatMoney(supportVehiclePrice("KIA_BONGO", options, values.data_servico))}`}</option>
              </select>
              <small>Ao alterar o carro de apoio, o adicional é somado automaticamente ao frete bruto informado.</small>
            </label>
          </>}
          {field("valor_frete_bruto", "Frete bruto (R$)", "text", sourceOriginalValue(source, "valor_frete_bruto") ? `Original na planilha: ${sourceOriginalValue(source, "valor_frete_bruto")}. Editável com auditoria; em branco recalcula pela tabela.` : freight.codigo_fonte_tarifa === "AGREGADOS_CD" ? "Em branco: calcula com rota, peso, nota e KM rodado, se os dados e a rota tarifária estiverem válidos." : freight.codigo_fonte_tarifa === "JUST_IN_TIME" ? "Em branco: calcula com zona, peso e o adicional opcional selecionado." : "Em branco: calcula pelo tipo de caminhão e pelo carro de apoio opcional.", "decimal")}
          {field("valor_avaria", "Avaria (R$)", "text", sourceOriginalValue(source, "valor_avaria") ? `Original na planilha: ${sourceOriginalValue(source, "valor_avaria")}.` : "Informe o valor em reais se houver avaria.", "decimal")}
          {field("valor_frete_pago", "Total líquido (R$)", "text", sourceOriginalValue(source, "valor_frete_pago") ? `Original na planilha: ${sourceOriginalValue(source, "valor_frete_pago")}. Atualizado automaticamente ao alterar bruto ou avaria.` : "Se deixar em branco, será calculado como frete bruto menos avaria.", "decimal")}
          {field("percentual_frete", "Percentual (%)", "text", sourceOriginalValue(source, "percentual_frete") ? `Original na planilha: ${sourceOriginalValue(source, "percentual_frete")}. Em branco, será recalculado pela nota.` : "Informe, por exemplo, 12 para 12%. Em branco, será calculado pela nota.", "decimal")}
          <label className={cx(formStyles, "field")}>Nome do cliente (opcional)
            <input type="text" maxLength={160} placeholder="Ex.: Maria Silva" value={values.nome_cliente} onChange={(event) => update("nome_cliente", event.target.value)} disabled={busy} />
          </label>
          <label className={cx(formStyles, "field")}>Código do cliente (opcional)
            <input type="text" maxLength={80} placeholder="Ex.: 12345" value={values.codigo_cliente} onChange={(event) => update("codigo_cliente", event.target.value)} disabled={busy} />
          </label>
          <label className={cx(formStyles, "field", "field-wide")}>Observação (opcional)
            <textarea maxLength={1000} rows={3} value={values.observacao} onChange={(event) => update("observacao", event.target.value)} disabled={busy} />
          </label>
        </div>
        {freight.tipo_transporte === "TRANSPORTADORA" && <div className={cx(formStyles, "distance-result")}><span>Hodômetro operacional</span><strong>Não se aplica</strong><small>JUST IN TIME e Paulo Cruz não usam KM no cálculo do frete; eventual KM original continua preservado na planilha de origem.</small></div>}
        {Boolean(source.ultima_edicao_manual) && <p className={cx(formStyles, "route-hint")}>Este lançamento já foi corrigido anteriormente. A próxima alteração também será auditada.</p>}
      </div>

      {error && <div className={cx(commonStyles, "notice notice-error", "form-message")} role="alert">{error}</div>}

      <div className={cx(formStyles, "form-actions")}>
        <span>O histórico da planilha será mantido junto com a nova revisão dos dados.</span>
        <div>
          <button className={cx(commonStyles, "button button-secondary")} type="button" onClick={onCancel} disabled={busy}>Voltar</button>
          <button className={cx(commonStyles, "button button-primary")} type="submit" disabled={busy}>{busy ? "Salvando…" : freight.valor_frete_bruto === null ? "Salvar e calcular frete" : "Salvar alterações"}</button>
        </div>
      </div>
    </form>
  );
}
