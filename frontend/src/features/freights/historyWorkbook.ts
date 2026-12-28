/**
 * Geração de planilha Excel (`.xlsx`) do histórico consolidado de Fretes via ExcelJS.
 */

import { Workbook } from "exceljs";
import { parseUtcTimestamp } from "../../shared/dateTime";
import type { CellValue } from "exceljs";
import type { FreightHistoryFilters, FreightResponse } from "./types";

const XLSX_MIME_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const headers = [
  "Data do serviço", "Modalidade", "Responsável", "Motorista da transportadora", "Rota / cidade",
  "Entregas", "Peso (kg)", "Valor da nota (R$)", "Quantidade de avarias", "Valor da avaria (R$)",
  "Frete bruto (R$)", "Percentual do frete", "Total líquido (R$)",
  "Situação do cálculo", "Motivo / pendência", "Situação do registro", "Justificativa de cancelamento",
  "Arquivo de origem", "Aba de origem", "Linha da planilha", "Criado em", "KM inicial", "KM final", "KM rodado",
  "Tipo de caminhão", "Carro de apoio", "Zona JUST IN TIME", "Adicionais JIT",
  "Código do cliente", "Nome do cliente", "Observação",
];

function dateValue(value: string): Date {
  return new Date(`${value.slice(0, 10)}T12:00:00`);
}

function numberValue(value: string | number | null): number | null {
  if (value === null || String(value).trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function paymentAmount(item: FreightResponse): number | null {
  const net = numberValue(item.valor_frete_pago);
  if (net !== null) return net;
  const gross = numberValue(item.valor_frete_bruto);
  const damage = numberValue(item.valor_avaria) ?? 0;
  return gross === null ? null : gross - damage;
}

function sourceOf(item: FreightResponse): Record<string, unknown> {
  const source = item.detalhe_calculo.importacao_planilha;
  return typeof source === "object" && source !== null ? source as Record<string, unknown> : {};
}

function sourceCell(value: unknown): CellValue {
  return typeof value === "string" || typeof value === "number" ? value : null;
}

function truckLabel(item: FreightResponse): string {
  return ({
    SAVEIRO: "Saveiro",
    KIA_BONGO: "Kia Bongo",
    CAMINHAO_3_4: "Caminhão 3/4",
    CAMINHAO_TOCO: "Caminhão toco",
  } as Record<string, string>)[item.tipo_caminhao ?? ""] ?? "";
}

function supportLabel(item: FreightResponse): string {
  if (item.carro_apoio === "SAVEIRO") return "Saveiro";
  if (item.carro_apoio === "KIA_BONGO") return "Bongo";
  return "";
}

function jitZoneLabel(item: FreightResponse): string {
  const zones = item.detalhe_calculo.zonas_jit;
  if (Array.isArray(zones)) {
    const names = zones.flatMap((zone) => {
      if (typeof zone !== "object" || zone === null || !("nome" in zone)) return [];
      return typeof zone.nome === "string" ? [zone.nome] : [];
    });
    if (names.length) return names.join(", ");
  }
  return item.codigos_zonas_jit?.join(", ") || item.codigo_zona_jit || "";
}

function filterDescription(filters: FreightHistoryFilters, count: number): string {
  const period = filters.data_de && filters.data_ate
    ? `${filters.data_de} a ${filters.data_ate}`
    : filters.data_de
      ? `a partir de ${filters.data_de}`
      : filters.data_ate
        ? `até ${filters.data_ate}`
        : "todas as datas";
  return `Período: ${period} · Tipo: ${filters.tipo_transporte ?? "todos"} · `
    + `Status: ${filters.status_calculo ?? "todos"} · Motorista ID: ${filters.id_motorista ?? "todos"} · `
    + `Rota: ${filters.rota_cidade ?? "todas"} · Transportadora: ${filters.codigo_transportadora ?? "todas"} · `
    + `Registros: ${count}`;
}

/** Gera a exportação local do histórico para a demonstração sem integração com a API. */
export async function createFreightHistoryWorkbook(
  items: FreightResponse[],
  filters: FreightHistoryFilters,
): Promise<Blob> {
  const workbook = new Workbook();
  workbook.creator = "Portal de Logística";
  workbook.title = "Histórico de Fretes";
  workbook.subject = "Exportação dos lançamentos filtrados no histórico";
  const worksheet = workbook.addWorksheet("Histórico", {
    views: [{ state: "frozen", ySplit: 3, showGridLines: false, zoomScale: 85 }],
  });
  worksheet.columns = [
    13, 22, 24, 25, 24, 11, 12, 16, 14, 16, 16, 17, 16, 21, 34, 16, 32, 25, 14, 14, 19, 12, 12, 12, 18, 16, 18, 24,
    18, 24, 32,
  ].map((width) => ({ width }));
  worksheet.mergeCells(1, 1, 1, headers.length);
  worksheet.getCell(1, 1).value = "Histórico de fretes";
  worksheet.getCell(1, 1).font = { name: "Calibri", size: 20, bold: true, color: { argb: "FFFFFFFF" } };
  worksheet.getCell(1, 1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF17324D" } };
  worksheet.getCell(1, 1).alignment = { vertical: "middle" };
  worksheet.getRow(1).height = 34;
  worksheet.mergeCells(2, 1, 2, headers.length);
  worksheet.getCell(2, 1).value = filterDescription(filters, items.length);
  worksheet.getCell(2, 1).font = { name: "Calibri", size: 10, italic: true, color: { argb: "FF536477" } };
  worksheet.getCell(2, 1).alignment = { vertical: "middle", wrapText: true };
  worksheet.getRow(2).height = 28;

  const header = worksheet.getRow(3);
  header.values = [undefined, ...headers];
  header.height = 34;
  header.eachCell((cell) => {
    cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF254B6E" } };
    cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
    cell.border = { bottom: { style: "medium", color: { argb: "FF17324D" } } };
  });

  items.forEach((item, index) => {
    const row = index + 4;
    const source = sourceOf(item);
    const support = supportLabel(item);
    const imported = source.arquivo ? source : {};
    const values: CellValue[] = [
      dateValue(item.data_servico),
      item.tipo_transporte === "AGREGADO" ? "Agregado" : item.tipo_transporte === "PROPRIO" ? "Frota própria" : "Transportadora independente",
      item.nome_transportador,
      item.nome_motorista_transportadora,
      item.rota_cidade,
      item.quantidade_entregas,
      numberValue(item.peso_kg),
      numberValue(item.valor_nota),
      item.quantidade_avarias,
      numberValue(item.valor_avaria),
      numberValue(item.valor_frete_bruto),
      numberValue(item.percentual_frete),
      paymentAmount(item),
      item.status_calculo === "CALCULADO" ? "Calculado" : "Pendente de conferência",
      item.motivo_pendencia,
      item.cancelado ? "Cancelado" : "Ativo",
      item.justificativa_cancelamento,
      sourceCell(imported.arquivo),
      sourceCell(imported.aba),
      sourceCell(imported.linha),
      parseUtcTimestamp(item.criado_em),
      item.tipo_transporte === "TRANSPORTADORA" ? "Não se aplica" : numberValue(item.km_inicial),
      item.tipo_transporte === "TRANSPORTADORA" ? "Não se aplica" : numberValue(item.km_final),
      item.tipo_transporte === "TRANSPORTADORA" ? "Não se aplica" : numberValue(item.km_rodado),
      truckLabel(item),
      support,
      jitZoneLabel(item),
      item.adicionais_jit.join(", "),
      item.codigo_cliente ?? null,
      item.nome_cliente ?? null,
      item.observacao ?? null,
    ];
    const dataRow = worksheet.getRow(row);
    dataRow.values = [undefined, ...values];
    dataRow.height = 24;
    dataRow.eachCell((cell, column) => {
      cell.font = { name: "Calibri", size: 10, color: { argb: "FF24364B" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: row % 2 === 0 ? "FFF5F8FB" : "FFFFFFFF" } };
      cell.alignment = {
        horizontal: [1, 2, 6, 9, 12, 14, 16, 19, 20, 21, 22, 23, 24, 25, 26, 27].includes(column) ? "center" : "left",
        vertical: "middle",
        wrapText: [3, 4, 5, 15, 17, 18, 27, 28, 30, 31].includes(column),
      };
      if ([8, 10, 11, 13].includes(column)) cell.numFmt = '"R$" #,##0.00;[Red]-"R$" #,##0.00';
      else if ([7, 22, 23, 24].includes(column)) cell.numFmt = "#,##0.000";
      else if (column === 1) cell.numFmt = "dd/mm/yyyy";
      else if (column === 12) cell.numFmt = "0.000%";
      else if (column === 21) cell.numFmt = "dd/mm/yyyy hh:mm";
      if (column === 14 && item.status_calculo !== "CALCULADO") {
        cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF99610E" } };
      }
      if (column === 16 && item.cancelado) {
        cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: "FF9D413B" } };
      }
    });
  });
  worksheet.autoFilter = { from: { row: 3, column: 1 }, to: { row: Math.max(3, items.length + 3), column: headers.length } };
  worksheet.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  const buffer = await workbook.xlsx.writeBuffer();
  return new Blob([buffer], { type: XLSX_MIME_TYPE });
}
