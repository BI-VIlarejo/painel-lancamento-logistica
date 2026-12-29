/**
 * Página de Cadastros Operacionais (`/rh/onibus/cadastros`, exige `ONIBUS:ADMINISTRAR`).
 *
 * Gerencia rotas (horários e distância em KM), ônibus (placa e capacidade), terminais
 * (geração única de código de pareamento e revogação) e o PIN universal de cadastro de
 * motoristas pelo aplicativo embarcado.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import styles from "./OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { formatApiDateTime, formatKm, onibusApi } from "../api";
import { PinInput, copyTextSafely, generateSecureNumericPin } from "../components/PinInput";
import type {
  OnibusPairingCodeResponse,
  OnibusRota,
  OnibusSentido,
  OnibusTerminal,
  OnibusUniversalCadastroPinStatus,
  OnibusVeiculo,
} from "../types";

type ActiveTab = "veiculos" | "rotas" | "terminais";
type StatusFilter = "ACTIVE" | "INACTIVE" | "ALL";

type VehicleForm = { nome: string; placa: string; capacidade: string };
type RouteForm = {
  nome: string;
  sentido_padrao: OnibusSentido;
  horario_previsto: string;
  distancia_km: string;
  pontos: string;
};
type TerminalForm = { apelido: string; id_veiculo: string };

type ToggleTarget =
  | { kind: "veiculo"; item: OnibusVeiculo; nextActive: boolean }
  | { kind: "rota"; item: OnibusRota; nextActive: boolean }
  | { kind: "terminal"; item: OnibusTerminal; nextActive: boolean };

const emptyVehicleForm = (): VehicleForm => ({ nome: "", placa: "", capacidade: "" });
const emptyRouteForm = (): RouteForm => ({
  nome: "",
  sentido_padrao: "ENTRADA",
  horario_previsto: "",
  distancia_km: "",
  pontos: "",
});
const emptyTerminalForm = (): TerminalForm => ({ apelido: "", id_veiculo: "" });

export function OnibusCadastrosPage() {
  const [tab, setTab] = useState<ActiveTab>("rotas");
  const didAutoPickTabRef = useRef(false);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("ACTIVE");
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);

  const [veiculos, setVeiculos] = useState<OnibusVeiculo[]>([]);
  const [rotas, setRotas] = useState<OnibusRota[]>([]);
  const [terminais, setTerminais] = useState<OnibusTerminal[]>([]);

  const [vehicleModal, setVehicleModal] = useState<{ open: boolean; editing: OnibusVeiculo | null }>({
    open: false,
    editing: null,
  });
  const [vehicleForm, setVehicleForm] = useState<VehicleForm>(emptyVehicleForm);

  const [routeModal, setRouteModal] = useState<{ open: boolean; editing: OnibusRota | null }>({
    open: false,
    editing: null,
  });
  const [routeForm, setRouteForm] = useState<RouteForm>(emptyRouteForm);

  const [terminalModal, setTerminalModal] = useState<{ open: boolean; editing: OnibusTerminal | null }>({
    open: false,
    editing: null,
  });
  const [terminalForm, setTerminalForm] = useState<TerminalForm>(emptyTerminalForm);

  const [formError, setFormError] = useState("");
  const [syncingCobliVehicleId, setSyncingCobliVehicleId] = useState<number | null>(null);
  const [toggleTarget, setToggleTarget] = useState<ToggleTarget | null>(null);
  const [pairingResult, setPairingResult] = useState<OnibusPairingCodeResponse | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [pairingCopyError, setPairingCopyError] = useState("");

  const [universalPinStatus, setUniversalPinStatus] = useState<OnibusUniversalCadastroPinStatus | null>(null);
  const [universalPinModalOpen, setUniversalPinModalOpen] = useState(false);
  const [universalPinValue, setUniversalPinValue] = useState("");
  const [universalPinConfirm, setUniversalPinConfirm] = useState("");
  const [universalPinVisible, setUniversalPinVisible] = useState(false);
  const [savedUniversalPin, setSavedUniversalPin] = useState<string | null>(null);
  const [copiedUniversalPin, setCopiedUniversalPin] = useState(false);
  const [universalPinError, setUniversalPinError] = useState("");
  const [confirmClearUniversalPin, setConfirmClearUniversalPin] = useState(false);
  const copiedPinTimerRef = useRef<number | null>(null);
  const copiedCodeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedPinTimerRef.current !== null) {
        window.clearTimeout(copiedPinTimerRef.current);
      }
      if (copiedCodeTimerRef.current !== null) {
        window.clearTimeout(copiedCodeTimerRef.current);
      }
    };
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const [busList, routeList, terminalList, pinConfig] = await Promise.all([
        onibusApi.listVeiculos(),
        onibusApi.listRotas(),
        onibusApi.listTerminais(),
        onibusApi.getUniversalCadastroPinStatus().catch(() => null),
      ]);
      setVeiculos(busList);
      setRotas(routeList);
      setTerminais(terminalList);
      setUniversalPinStatus(pinConfig);
      if (!didAutoPickTabRef.current) {
        didAutoPickTabRef.current = true;
        if (!busList.some((item) => item.ativo)) {
          setTab("veiculos");
        }
      }
    } catch (error: unknown) {
      setLoadError(messageFromApiError(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const activeBuses = useMemo(() => veiculos.filter((item) => item.ativo), [veiculos]);
  const activeRoutes = useMemo(() => rotas.filter((item) => item.ativo), [rotas]);
  const activeTerminals = useMemo(() => terminais.filter((item) => item.ativo), [terminais]);
  const pairedTerminals = useMemo(() => terminais.filter((item) => item.pareado), [terminais]);

  const normalizedSearch = search.trim().toLowerCase();

  const visibleVeiculos = useMemo(
    () =>
      veiculos.filter((item) => {
        if (statusFilter === "ACTIVE" && !item.ativo) return false;
        if (statusFilter === "INACTIVE" && item.ativo) return false;
        if (!normalizedSearch) return true;
        return (
          item.nome.toLowerCase().includes(normalizedSearch)
          || (item.placa ?? "").toLowerCase().includes(normalizedSearch)
        );
      }),
    [veiculos, statusFilter, normalizedSearch],
  );

  const visibleRotas = useMemo(
    () =>
      rotas.filter((item) => {
        if (statusFilter === "ACTIVE" && !item.ativo) return false;
        if (statusFilter === "INACTIVE" && item.ativo) return false;
        if (!normalizedSearch) return true;
        return (
          item.nome.toLowerCase().includes(normalizedSearch)
          || (item.pontos ?? "").toLowerCase().includes(normalizedSearch)
          || (item.horario_previsto ?? "").includes(normalizedSearch)
        );
      }),
    [rotas, statusFilter, normalizedSearch],
  );

  const visibleTerminais = useMemo(
    () =>
      terminais.filter((item) => {
        if (statusFilter === "ACTIVE" && !item.ativo) return false;
        if (statusFilter === "INACTIVE" && item.ativo) return false;
        if (!normalizedSearch) return true;
        return (
          item.apelido.toLowerCase().includes(normalizedSearch)
          || (item.nome_veiculo ?? "").toLowerCase().includes(normalizedSearch)
        );
      }),
    [terminais, statusFilter, normalizedSearch],
  );

  const openVehicleCreate = () => {
    setFormError("");
    setVehicleForm(emptyVehicleForm());
    setVehicleModal({ open: true, editing: null });
  };

  const openVehicleEdit = (item: OnibusVeiculo) => {
    setFormError("");
    setVehicleForm({
      nome: item.nome,
      placa: item.placa ?? "",
      capacidade: item.capacidade !== null ? String(item.capacidade) : "",
    });
    setVehicleModal({ open: true, editing: item });
  };

  const submitVehicle = async (event: FormEvent) => {
    event.preventDefault();
    setFormError("");
    const capacidadeNum = vehicleForm.capacidade.trim() ? Number(vehicleForm.capacidade.trim()) : null;
    if (capacidadeNum !== null && (!Number.isInteger(capacidadeNum) || capacidadeNum < 1 || capacidadeNum > 200)) {
      setFormError("A capacidade deve ser um número inteiro entre 1 e 200 lugares.");
      return;
    }

    setSaving(true);
    try {
      const payload = {
        nome: vehicleForm.nome.trim(),
        placa: vehicleForm.placa.trim() || null,
        capacidade: capacidadeNum,
      };
      if (vehicleModal.editing) {
        await onibusApi.updateVeiculo(vehicleModal.editing.id_veiculo, payload);
        setNotice(`Ônibus "${payload.nome}" atualizado com sucesso.`);
      } else {
        await onibusApi.createVeiculo(payload);
        setNotice(`Ônibus "${payload.nome}" cadastrado com sucesso.`);
      }
      setVehicleModal({ open: false, editing: null });
      await loadAll();
    } catch (error: unknown) {
      setFormError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const handleSyncVehicleCobli = async (item: OnibusVeiculo) => {
    if (!item.placa) {
      setLoadError(`Cadastre a placa do ônibus "${item.nome}" antes de vincular à Cobli.`);
      return;
    }
    setSyncingCobliVehicleId(item.id_veiculo);
    setLoadError("");
    setNotice("");
    try {
      const updated = await onibusApi.syncVeiculoCobli(item.id_veiculo);
      setVeiculos((prev) => prev.map((v) => (v.id_veiculo === updated.id_veiculo ? updated : v)));
      setNotice(
        `Ônibus "${updated.nome}" (${updated.placa}) vinculado ao rastreador Cobli ${updated.cobli_device_id ?? ""}.`,
      );
    } catch (error: unknown) {
      setLoadError(messageFromApiError(error));
    } finally {
      setSyncingCobliVehicleId(null);
    }
  };

  const openRouteCreate = () => {
    setFormError("");
    setRouteForm(emptyRouteForm());
    setRouteModal({ open: true, editing: null });
  };

  const openRouteEdit = (item: OnibusRota) => {
    setFormError("");
    setRouteForm({
      nome: item.nome,
      sentido_padrao: item.sentido_padrao,
      horario_previsto: item.horario_previsto ?? "",
      distancia_km: String(item.distancia_km).replace(".", ","),
      pontos: item.pontos ?? "",
    });
    setRouteModal({ open: true, editing: item });
  };

  const openRouteDuplicate = (item: OnibusRota) => {
    setFormError("");
    const baseName = item.nome.replace(/\s*[·\-–]?\s*\b\d{2}:\d{2}\b\s*$/, "").trim();
    setRouteForm({
      nome: baseName ? `${baseName} · ` : item.nome,
      sentido_padrao: item.sentido_padrao,
      horario_previsto: "",
      distancia_km: String(item.distancia_km).replace(".", ","),
      pontos: item.pontos ?? "",
    });
    setRouteModal({ open: true, editing: null });
  };

  const submitRoute = async (event: FormEvent) => {
    event.preventDefault();
    setFormError("");
    const kmClean = routeForm.distancia_km.trim().replace(",", ".");
    const kmNum = Number(kmClean);
    const kmRounded = Number.isFinite(kmNum) ? Number(kmNum.toFixed(1)) : Number.NaN;
    if (!kmClean || !Number.isFinite(kmRounded) || kmRounded < 0.1 || kmRounded > 99999.9) {
      setFormError("Informe a distância da rota em quilômetros entre 0,1 e 99.999,9 km.");
      return;
    }

    const rawHorario = routeForm.horario_previsto.trim();
    const normalizedHorario = rawHorario ? rawHorario.slice(0, 5) : null;
    if (normalizedHorario && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(normalizedHorario)) {
      setFormError("Informe um horário previsto válido no formato HH:MM.");
      return;
    }

    setSaving(true);
    try {
      const payload = {
        nome: routeForm.nome.trim(),
        sentido_padrao: routeForm.sentido_padrao,
        horario_previsto: normalizedHorario,
        distancia_km: kmRounded.toFixed(1),
        pontos: routeForm.pontos.trim() || null,
      };
      if (routeModal.editing) {
        await onibusApi.updateRota(routeModal.editing.id_rota, payload);
        setNotice(`Rota "${payload.nome}" atualizada com sucesso.`);
      } else {
        await onibusApi.createRota(payload);
        setNotice(`Rota "${payload.nome}" cadastrada com sucesso.`);
      }
      setRouteModal({ open: false, editing: null });
      await loadAll();
    } catch (error: unknown) {
      setFormError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const openTerminalCreate = () => {
    setFormError("");
    setTerminalForm({
      apelido: "",
      id_veiculo: activeBuses.length === 1 ? String(activeBuses[0].id_veiculo) : "",
    });
    setTerminalModal({ open: true, editing: null });
  };

  const openTerminalEdit = (item: OnibusTerminal) => {
    setFormError("");
    setTerminalForm({
      apelido: item.apelido,
      id_veiculo: item.id_veiculo !== null ? String(item.id_veiculo) : "",
    });
    setTerminalModal({ open: true, editing: item });
  };

  const submitTerminal = async (event: FormEvent) => {
    event.preventDefault();
    setFormError("");
    setSaving(true);
    try {
      const payload = {
        apelido: terminalForm.apelido.trim(),
        id_veiculo: terminalForm.id_veiculo ? Number(terminalForm.id_veiculo) : null,
      };
      if (terminalModal.editing) {
        await onibusApi.updateTerminal(terminalModal.editing.id_terminal, payload);
        setNotice(`Terminal "${payload.apelido}" atualizado com sucesso.`);
      } else {
        await onibusApi.createTerminal(payload);
        setNotice(`Terminal "${payload.apelido}" cadastrado com sucesso.`);
      }
      setTerminalModal({ open: false, editing: null });
      await loadAll();
    } catch (error: unknown) {
      setFormError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateCode = async (terminal: OnibusTerminal) => {
    setLoadError("");
    setNotice("");
    setSaving(true);
    try {
      const generated = await onibusApi.generatePairingCode(terminal.id_terminal);
      setCopiedCode(false);
      setPairingCopyError("");
      setPairingResult(generated);
      await loadAll();
    } catch (error: unknown) {
      setLoadError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const copyPairingCode = async () => {
    if (!pairingResult) return;
    const copied = await copyTextSafely(pairingResult.codigo_pareamento);
    if (!copied) {
      setCopiedCode(false);
      setPairingCopyError("Não foi possível copiar automaticamente. Anote ou selecione o código exibido acima.");
      return;
    }
    setPairingCopyError("");
    setCopiedCode(true);
    if (copiedCodeTimerRef.current !== null) {
      window.clearTimeout(copiedCodeTimerRef.current);
    }
    copiedCodeTimerRef.current = window.setTimeout(() => {
      setCopiedCode(false);
      copiedCodeTimerRef.current = null;
    }, 2500);
  };

  const confirmToggle = async () => {
    if (!toggleTarget) return;
    setSaving(true);
    setLoadError("");
    try {
      if (toggleTarget.kind === "veiculo") {
        await onibusApi.updateVeiculo(toggleTarget.item.id_veiculo, { ativo: toggleTarget.nextActive });
        setNotice(`Ônibus "${toggleTarget.item.nome}" ${toggleTarget.nextActive ? "reativado" : "inativado"}.`);
      } else if (toggleTarget.kind === "rota") {
        await onibusApi.updateRota(toggleTarget.item.id_rota, { ativo: toggleTarget.nextActive });
        setNotice(`Rota "${toggleTarget.item.nome}" ${toggleTarget.nextActive ? "reativada" : "inativada"}.`);
      } else {
        await onibusApi.updateTerminal(toggleTarget.item.id_terminal, { ativo: toggleTarget.nextActive });
        setNotice(
          toggleTarget.nextActive
            ? `Terminal "${toggleTarget.item.apelido}" reativado.`
            : `Terminal "${toggleTarget.item.apelido}" desativado e credencial revogada.`,
        );
      }
      setToggleTarget(null);
      await loadAll();
    } catch (error: unknown) {
      setLoadError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const openCreateForTab = () => {
    if (tab === "veiculos") openVehicleCreate();
    else if (tab === "rotas") openRouteCreate();
    else openTerminalCreate();
  };

  const closeUniversalPinModal = useCallback(() => {
    setUniversalPinModalOpen(false);
    setUniversalPinValue("");
    setUniversalPinConfirm("");
    setUniversalPinVisible(false);
    setSavedUniversalPin(null);
    setCopiedUniversalPin(false);
    setUniversalPinError("");
  }, []);

  const hasAnyModalOpen =
    vehicleModal.open
    || routeModal.open
    || terminalModal.open
    || Boolean(pairingResult)
    || Boolean(toggleTarget)
    || universalPinModalOpen
    || confirmClearUniversalPin;

  useEffect(() => {
    if (!hasAnyModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || saving) return;
      if (confirmClearUniversalPin) setConfirmClearUniversalPin(false);
      else if (universalPinModalOpen) closeUniversalPinModal();
      else if (toggleTarget) setToggleTarget(null);
      else if (pairingResult) setPairingResult(null);
      else if (terminalModal.open) setTerminalModal({ open: false, editing: null });
      else if (routeModal.open) setRouteModal({ open: false, editing: null });
      else if (vehicleModal.open) setVehicleModal({ open: false, editing: null });
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    hasAnyModalOpen,
    saving,
    confirmClearUniversalPin,
    universalPinModalOpen,
    toggleTarget,
    pairingResult,
    terminalModal.open,
    routeModal.open,
    vehicleModal.open,
    closeUniversalPinModal,
  ]);

  const openUniversalPinModal = () => {
    setUniversalPinValue("");
    setUniversalPinConfirm("");
    setUniversalPinVisible(false);
    setSavedUniversalPin(null);
    setCopiedUniversalPin(false);
    setUniversalPinError("");
    setUniversalPinModalOpen(true);
  };

  const handleGenerateUniversalPin = () => {
    const generated = generateSecureNumericPin(6);
    setUniversalPinValue(generated);
    setUniversalPinConfirm(generated);
    setUniversalPinVisible(true);
    setUniversalPinError("");
  };

  const handleCopySavedUniversalPin = async () => {
    if (!savedUniversalPin) return;
    const copied = await copyTextSafely(savedUniversalPin);
    if (!copied) {
      setCopiedUniversalPin(false);
      setUniversalPinError("Não foi possível copiar automaticamente. Anote ou selecione o PIN exibido acima.");
      return;
    }
    setUniversalPinError("");
    setCopiedUniversalPin(true);
    if (copiedPinTimerRef.current !== null) {
      window.clearTimeout(copiedPinTimerRef.current);
    }
    copiedPinTimerRef.current = window.setTimeout(() => {
      setCopiedUniversalPin(false);
      copiedPinTimerRef.current = null;
    }, 2500);
  };

  const submitUniversalPin = async (event: FormEvent) => {
    event.preventDefault();
    setUniversalPinError("");
    const cleaned = universalPinValue.trim();
    if (!/^[0-9]{6,8}$/.test(cleaned)) {
      setUniversalPinError("O PIN universal deve conter de 6 a 8 dígitos numéricos (apenas números).");
      return;
    }
    if (cleaned !== universalPinConfirm.trim()) {
      setUniversalPinError("A confirmação do PIN universal não confere.");
      return;
    }
    setSaving(true);
    try {
      const updated = await onibusApi.setUniversalCadastroPin({ pin: cleaned });
      setUniversalPinStatus(updated);
      setUniversalPinValue("");
      setUniversalPinConfirm("");
      setUniversalPinVisible(false);
      setCopiedUniversalPin(false);
      setSavedUniversalPin(cleaned);
      setNotice("PIN universal de cadastro de motorista atualizado com sucesso.");
    } catch (error: unknown) {
      setUniversalPinError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmClearUniversalPin = async () => {
    setSaving(true);
    setLoadError("");
    try {
      const updated = await onibusApi.clearUniversalCadastroPin();
      setUniversalPinStatus(updated);
      setConfirmClearUniversalPin(false);
      setNotice("PIN universal desativado. Novos cadastros de motorista pelo terminal exigem configurar outro PIN.");
    } catch (error: unknown) {
      setLoadError(messageFromApiError(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className={cx(styles, commonStyles, "portal-page page-stack onibus-page")}>
      <header className={cx(styles, commonStyles, "page-heading-row page-header")}>
        <div>
          <h1>Ônibus, rotas e terminais</h1>
          <p className={cx(styles, commonStyles, "page-lead")}>
            Gerencie as rotas (horários e distâncias em KM), os celulares fixos pareados e os dados do ônibus.
          </p>
        </div>
      </header>

      <section className={cx(styles, commonStyles, "summary-strip")} aria-label="Resumo dos cadastros">
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Ônibus ativos</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{activeBuses.length}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>{veiculos.length} no total</span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Rotas ativas</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{activeRoutes.length}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>{rotas.length} cadastradas</span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Terminais ativos</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{activeTerminals.length}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>Fixos e reserva</span>
        </div>
        <div className={cx(styles, commonStyles, "summary-cell")}>
          <span className={cx(styles, commonStyles, "summary-label")}>Terminais pareados</span>
          <strong className={cx(styles, commonStyles, "summary-value")}>{pairedTerminals.length}</strong>
          <span className={cx(styles, commonStyles, "summary-hint")}>Com credencial ativa</span>
        </div>
      </section>

      {notice && (
        <div className={cx(styles, commonStyles, "notice notice-success")} role="status">
          <span>{notice}</span>
          <button type="button" aria-label="Fechar aviso" onClick={() => setNotice("")}>×</button>
        </div>
      )}
      {loadError && (
        <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">
          <span>{loadError}</span>
          <button
            type="button"
            className={cx(styles, commonStyles, "button button-secondary")}
            onClick={() => void loadAll()}
          >
            Tentar novamente
          </button>
        </div>
      )}

      <div className={cx(styles, commonStyles, "tab-bar")} role="tablist" aria-label="Seções de cadastro">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "rotas"}
          className={cx(styles, commonStyles, `tab-btn${tab === "rotas" ? " tab-btn-active" : ""}`)}
          onClick={() => { setTab("rotas"); setSearch(""); }}
        >
          <span className={cx(styles, commonStyles, "tab-btn-copy")}>
            <strong>Rotas</strong>
            <small>Horários previstos, pontos e KM</small>
          </span>
          <span className={cx(styles, commonStyles, "tab-count")}>{activeRoutes.length}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={tab === "terminais"}
          className={cx(styles, commonStyles, `tab-btn${tab === "terminais" ? " tab-btn-active" : ""}`)}
          onClick={() => { setTab("terminais"); setSearch(""); }}
        >
          <span className={cx(styles, commonStyles, "tab-btn-copy")}>
            <strong>Terminais</strong>
            <small>Celulares fixos e códigos de pareamento</small>
          </span>
          <span className={cx(styles, commonStyles, "tab-count")}>{activeTerminals.length}</span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={tab === "veiculos"}
          className={cx(styles, commonStyles, `tab-btn${tab === "veiculos" ? " tab-btn-active" : ""}`)}
          onClick={() => { setTab("veiculos"); setSearch(""); }}
        >
          <span className={cx(styles, commonStyles, "tab-btn-copy")}>
            <strong>Ônibus</strong>
            <small>Placa e capacidade</small>
          </span>
          <span className={cx(styles, commonStyles, "tab-count")}>{activeBuses.length}</span>
        </button>
      </div>

      <section className={cx(styles, commonStyles, "panel")}>
        <div className={cx(styles, commonStyles, "panel-toolbar")}>
          <div className={cx(styles, commonStyles, "panel-toolbar-copy")}>
            <h2>
              {tab === "veiculos"
                ? "Ônibus cadastrados"
                : tab === "rotas"
                  ? "Rotas e distâncias"
                  : "Terminais (celulares do ônibus)"}
            </h2>
            <p>
              {tab === "veiculos"
                ? "Veículos disponíveis para vínculo com os terminais e rastreamento Cobli pela placa."
                : tab === "rotas"
                  ? "Rotas opcionais para viagens fixas; em viagens de trajeto livre, a quilometragem real é calculada automaticamente pela Cobli."
                  : "Gere um código de pareamento sem expiração (reutilizável até gerar outro) ou desative o terminal para revogar o acesso imediatamente."}
            </p>
          </div>
          <div className={cx(styles, commonStyles, "toolbar-actions")}>
            <button
              type="button"
              className={cx(styles, commonStyles, "button button-primary")}
              onClick={openCreateForTab}
            >
              {tab === "veiculos" ? "Novo ônibus" : tab === "rotas" ? "Nova rota" : "Novo terminal"}
            </button>
          </div>
        </div>

        {tab === "terminais" && universalPinStatus && (
          <div style={{ padding: "14px 20px", borderBottom: "1px solid #edf0ed" }}>
            <div
              className={cx(
                styles,
                commonStyles,
                `bio-guide-card ${
                  universalPinStatus.disponivel && universalPinStatus.configurado
                    ? "bio-guide-card-ok"
                    : "bio-guide-card-warn"
                }`,
              )}
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
              }}
            >
              <div style={{ flex: "1 1 280px", minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "4px" }}>
                  <strong style={{ color: "var(--brand-navy)", fontSize: "14px" }}>
                    PIN universal para cadastrar motorista no celular
                  </strong>
                  {!universalPinStatus.disponivel ? (
                    <span className={cx(styles, commonStyles, "tag tag-warning")}>Banco pendente</span>
                  ) : universalPinStatus.configurado ? (
                    <span className={cx(styles, commonStyles, "tag tag-active")}>Ativo</span>
                  ) : (
                    <span className={cx(styles, commonStyles, "tag tag-warning")}>Não definido</span>
                  )}
                </div>
                <p style={{ margin: 0, fontSize: "12px", color: "var(--muted)" }}>
                  {!universalPinStatus.disponivel
                    ? "A tabela de configuração ainda não foi criada no banco de dados. Aplique a migration antes de definir o PIN universal."
                    : universalPinStatus.configurado
                      ? `Autoriza cadastrar novos motoristas diretamente no terminal.${
                          universalPinStatus.atualizado_em
                            ? ` Atualizado em ${formatApiDateTime(universalPinStatus.atualizado_em)}${
                                universalPinStatus.atualizado_por_nome ? ` por ${universalPinStatus.atualizado_por_nome}` : ""
                              }.`
                            : ""
                        }`
                      : "Defina um PIN numérico de 6 a 8 dígitos para liberar o cadastro de novos motoristas pelo aparelho do ônibus."}
                </p>
              </div>
              {universalPinStatus.disponivel && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-primary")}
                    disabled={saving}
                    onClick={openUniversalPinModal}
                  >
                    {universalPinStatus.configurado ? "Alterar PIN universal" : "Definir PIN universal"}
                  </button>
                  {universalPinStatus.configurado && (
                    <button
                      type="button"
                      className={cx(styles, commonStyles, "button button-secondary")}
                      disabled={saving}
                      onClick={() => setConfirmClearUniversalPin(true)}
                    >
                      Desativar
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        <div className={cx(styles, commonStyles, "filter-bar")}>
          <div className={cx(styles, commonStyles, "filter-group")}>
            <label className={cx(styles, commonStyles, "search-box")}>
              <span className={cx(styles, commonStyles, "visually-hidden")}>Buscar</span>
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={
                  tab === "veiculos"
                    ? "Buscar por nome ou placa..."
                    : tab === "rotas"
                      ? "Buscar por rota, horário ou ponto..."
                      : "Buscar por apelido ou ônibus vinculado..."
                }
              />
            </label>
          </div>

          <div className={cx(styles, commonStyles, "status-switch")} role="group" aria-label="Filtrar por situação">
            <button
              type="button"
              className={cx(styles, commonStyles, statusFilter === "ACTIVE" ? "status-switch-active" : "")}
              onClick={() => setStatusFilter("ACTIVE")}
            >
              Ativos
            </button>
            <button
              type="button"
              className={cx(styles, commonStyles, statusFilter === "INACTIVE" ? "status-switch-active" : "")}
              onClick={() => setStatusFilter("INACTIVE")}
            >
              Inativos
            </button>
            <button
              type="button"
              className={cx(styles, commonStyles, statusFilter === "ALL" ? "status-switch-active" : "")}
              onClick={() => setStatusFilter("ALL")}
            >
              Todos
            </button>
          </div>
        </div>

        {loading ? (
          <div className={cx(styles, commonStyles, "loading-card")}>
            <span className={cx(styles, commonStyles, "spinner spinner-green")} />
            <span>Carregando cadastros...</span>
          </div>
        ) : tab === "veiculos" ? (
          visibleVeiculos.length === 0 ? (
            <div className={cx(styles, commonStyles, "empty-state")}>
              <h3>Nenhum ônibus encontrado</h3>
              <p>Cadastre o ônibus da frota ou ajuste os filtros para visualizar veículos inativos.</p>
            </div>
          ) : (
            <div className={cx(styles, commonStyles, "data-table-scroll data-table-scroll-cards")}>
              <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                <thead>
                  <tr>
                    <th>Ônibus</th>
                    <th>Placa</th>
                    <th>Rastreador Cobli</th>
                    <th>Capacidade</th>
                    <th>Situação</th>
                    <th style={{ textAlign: "right" }}>Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleVeiculos.map((item) => (
                    <tr key={item.id_veiculo}>
                      <td data-label="Ônibus">
                        <strong>{item.nome}</strong>
                        <span className={cx(styles, commonStyles, "subtext")}>
                          Atualizado em {formatApiDateTime(item.atualizado_em)}
                        </span>
                      </td>
                      <td data-label="Placa">
                        <span className={cx(styles, commonStyles, "mono")}>{item.placa ?? "—"}</span>
                      </td>
                      <td data-label="Rastreador Cobli">
                        {item.cobli_device_id ? (
                          <div>
                            <span className={cx(styles, commonStyles, "tag tag-active")}>Vinculado</span>
                            <span className={cx(styles, commonStyles, "subtext mono")}>
                              {item.cobli_device_id}
                            </span>
                          </div>
                        ) : item.placa ? (
                          <span className={cx(styles, commonStyles, "tag tag-warning")}>Pendente vínculo</span>
                        ) : (
                          <span className={cx(styles, commonStyles, "subtext")}>Informe a placa</span>
                        )}
                      </td>
                      <td data-label="Capacidade"><span>{item.capacidade !== null ? `${item.capacidade} lugares` : "—"}</span></td>
                      <td data-label="Situação">
                        <span className={cx(styles, commonStyles, `tag ${item.ativo ? "tag-active" : "tag-inactive"}`)}>
                          {item.ativo ? "Ativo" : "Inativo"}
                        </span>
                      </td>
                      <td data-card-actions="true">
                        <div className={cx(styles, commonStyles, "row-actions")}>
                          {item.placa && item.ativo && (
                            <button
                              type="button"
                              className={cx(styles, commonStyles, "table-action")}
                              disabled={syncingCobliVehicleId === item.id_veiculo}
                              onClick={() => void handleSyncVehicleCobli(item)}
                            >
                              {syncingCobliVehicleId === item.id_veiculo
                                ? "Vinculando..."
                                : item.cobli_device_id
                                  ? "Revalidar Cobli"
                                  : "Vincular Cobli"}
                            </button>
                          )}
                          <button
                            type="button"
                            className={cx(styles, commonStyles, "table-action")}
                            onClick={() => openVehicleEdit(item)}
                          >
                            Editar
                          </button>
                          <button
                            type="button"
                            className={cx(styles, commonStyles, `table-action${item.ativo ? " table-action-danger" : ""}`)}
                            onClick={() => setToggleTarget({ kind: "veiculo", item, nextActive: !item.ativo })}
                          >
                            {item.ativo ? "Inativar" : "Reativar"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : tab === "rotas" ? (
          visibleRotas.length === 0 ? (
            <div className={cx(styles, commonStyles, "empty-state")}>
              <h3>Nenhuma rota encontrada</h3>
              <p>O motorista já pode iniciar viagens livres sem rota fixa; cadastre rotas aqui apenas quando quiser vincular horários ou distâncias planejadas.</p>
            </div>
          ) : (
            <div className={cx(styles, commonStyles, "data-table-scroll data-table-scroll-cards")}>
              <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
                <thead>
                  <tr>
                    <th>Rota</th>
                    <th>Sentido</th>
                    <th>Horário</th>
                    <th>Distância</th>
                    <th>Situação</th>
                    <th style={{ textAlign: "right" }}>Ações</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRotas.map((item) => (
                    <tr key={item.id_rota}>
                      <td data-label="Rota" data-card-stack="true">
                        <strong>{item.nome}</strong>
                        {item.pontos && (
                          <span className={cx(styles, commonStyles, "subtext")}>{item.pontos}</span>
                        )}
                      </td>
                      <td data-label="Sentido">
                        <span className={cx(styles, commonStyles, `tag ${item.sentido_padrao === "ENTRADA" ? "tag-navy" : "tag-blue"}`)}>
                          {item.sentido_padrao === "ENTRADA" ? "Entrada" : "Saída"}
                        </span>
                      </td>
                      <td data-label="Horário">
                        <span className={cx(styles, commonStyles, "mono")}>{item.horario_previsto ?? "—"}</span>
                      </td>
                      <td data-label="Distância">
                        <strong>{formatKm(item.distancia_km)}</strong>
                      </td>
                      <td data-label="Situação">
                        <span className={cx(styles, commonStyles, `tag ${item.ativo ? "tag-active" : "tag-inactive"}`)}>
                          {item.ativo ? "Ativa" : "Inativa"}
                        </span>
                      </td>
                      <td data-card-actions="true">
                        <div className={cx(styles, commonStyles, "row-actions")}>
                          <button
                            type="button"
                            className={cx(styles, commonStyles, "table-action")}
                            onClick={() => openRouteDuplicate(item)}
                          >
                            Duplicar
                          </button>
                          <button
                            type="button"
                            className={cx(styles, commonStyles, "table-action")}
                            onClick={() => openRouteEdit(item)}
                          >
                            Editar
                          </button>
                          <button
                            type="button"
                            className={cx(styles, commonStyles, `table-action${item.ativo ? " table-action-danger" : ""}`)}
                            onClick={() => setToggleTarget({ kind: "rota", item, nextActive: !item.ativo })}
                          >
                            {item.ativo ? "Inativar" : "Reativar"}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : visibleTerminais.length === 0 ? (
          <div className={cx(styles, commonStyles, "empty-state")}>
            <h3>Nenhum terminal encontrado</h3>
            <p>Cadastre o celular fixo do ônibus e o aparelho reserva para gerar códigos de pareamento.</p>
          </div>
        ) : (
          <div className={cx(styles, commonStyles, "data-table-scroll data-table-scroll-cards")}>
            <table className={cx(styles, commonStyles, "data-table responsive-cards-table")}>
              <thead>
                <tr>
                  <th>Terminal</th>
                  <th>Ônibus vinculado</th>
                  <th>Pareamento</th>
                  <th>Situação</th>
                  <th style={{ textAlign: "right" }}>Ações</th>
                </tr>
              </thead>
              <tbody>
                {visibleTerminais.map((item) => (
                  <tr key={item.id_terminal}>
                    <td data-label="Terminal">
                      <strong>{item.apelido}</strong>
                      <span className={cx(styles, commonStyles, "subtext")}>
                        {item.ultimo_contato_em
                          ? `Último contato: ${formatApiDateTime(item.ultimo_contato_em)}`
                          : "Sem contato registrado"}
                      </span>
                    </td>
                    <td data-label="Ônibus vinculado">{item.nome_veiculo ? <span>{item.nome_veiculo}</span> : <span className={cx(styles, commonStyles, "subtext")}>Sem vínculo (reserva)</span>}</td>
                    <td data-label="Pareamento">
                      {item.pareado ? (
                        <>
                          <span className={cx(styles, commonStyles, "tag tag-active")}>Pareado</span>
                          <span className={cx(styles, commonStyles, "subtext")}>
                            Desde {formatApiDateTime(item.pareado_em)}
                          </span>
                        </>
                      ) : (
                        <>
                          <span className={cx(styles, commonStyles, "tag tag-warning")}>Não pareado</span>
                          {item.pareamento_expira_em ? (
                            <span className={cx(styles, commonStyles, "subtext")}>
                              Último código expira em {formatApiDateTime(item.pareamento_expira_em)}
                            </span>
                          ) : item.possui_codigo_pareamento ? (
                            <span className={cx(styles, commonStyles, "subtext")}>
                              Código ativo sem expiração (reutilizável)
                            </span>
                          ) : null}
                        </>
                      )}
                    </td>
                    <td data-label="Situação">
                      <span className={cx(styles, commonStyles, `tag ${item.ativo ? "tag-active" : "tag-inactive"}`)}>
                        {item.ativo ? "Ativo" : "Desativado"}
                      </span>
                    </td>
                    <td data-card-actions="true">
                      <div className={cx(styles, commonStyles, "row-actions")}>
                        {item.ativo && (
                          <button
                            type="button"
                            className={cx(styles, commonStyles, "table-action")}
                            disabled={saving}
                            onClick={() => void handleGenerateCode(item)}
                          >
                            Gerar código
                          </button>
                        )}
                        <button
                          type="button"
                          className={cx(styles, commonStyles, "table-action")}
                          onClick={() => openTerminalEdit(item)}
                        >
                          Editar
                        </button>
                        <button
                          type="button"
                          className={cx(styles, commonStyles, `table-action${item.ativo ? " table-action-danger" : ""}`)}
                          onClick={() => setToggleTarget({ kind: "terminal", item, nextActive: !item.ativo })}
                        >
                          {item.ativo ? "Desativar" : "Reativar"}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Modal Ônibus */}
      {vehicleModal.open && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="vehicle-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) setVehicleModal({ open: false, editing: null });
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>CADASTRO DE VEÍCULO</p>
                <h2 id="vehicle-modal-title">{vehicleModal.editing ? "Editar ônibus" : "Novo ônibus"}</h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                disabled={saving}
                onClick={() => setVehicleModal({ open: false, editing: null })}
              >
                ×
              </button>
            </div>
            <form className={cx(styles, commonStyles, "modal-body")} onSubmit={(event) => void submitVehicle(event)}>
              {formError && <div className={cx(styles, commonStyles, "notice notice-error")}>{formError}</div>}
              <label className={cx(styles, commonStyles, "form-field")}>
                Nome de identificação *
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={80}
                  value={vehicleForm.nome}
                  onChange={(event) => setVehicleForm((prev) => ({ ...prev, nome: event.target.value }))}
                  placeholder="Ex.: Ônibus 01 · Frota Vilarejo"
                />
              </label>
              <div className={cx(styles, commonStyles, "field-grid-two")}>
                <label className={cx(styles, commonStyles, "form-field")}>
                  Placa (opcional)
                  <input
                    type="text"
                    maxLength={12}
                    value={vehicleForm.placa}
                    onChange={(event) => setVehicleForm((prev) => ({ ...prev, placa: event.target.value.toUpperCase() }))}
                    placeholder="ABC1D23"
                  />
                  <small>7 caracteres alfanuméricos, sem traço obrigatório.</small>
                </label>
                <label className={cx(styles, commonStyles, "form-field")}>
                  Capacidade de lugares (opcional)
                  <input
                    type="number"
                    min={1}
                    max={200}
                    value={vehicleForm.capacidade}
                    onChange={(event) => setVehicleForm((prev) => ({ ...prev, capacidade: event.target.value }))}
                    placeholder="Ex.: 44"
                  />
                </label>
              </div>
              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => setVehicleModal({ open: false, editing: null })}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className={cx(styles, commonStyles, "button button-primary")}
                  disabled={saving}
                >
                  {saving ? "Salvando..." : vehicleModal.editing ? "Salvar alterações" : "Cadastrar ônibus"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Rota */}
      {routeModal.open && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="route-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) setRouteModal({ open: false, editing: null });
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>CADASTRO DE ROTA</p>
                <h2 id="route-modal-title">{routeModal.editing ? "Editar rota" : "Nova rota"}</h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                disabled={saving}
                onClick={() => setRouteModal({ open: false, editing: null })}
              >
                ×
              </button>
            </div>
            <form className={cx(styles, commonStyles, "modal-body")} onSubmit={(event) => void submitRoute(event)}>
              {formError && <div className={cx(styles, commonStyles, "notice notice-error")}>{formError}</div>}
              <label className={cx(styles, commonStyles, "form-field")}>
                Nome da rota *
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={120}
                  value={routeForm.nome}
                  onChange={(event) => setRouteForm((prev) => ({ ...prev, nome: event.target.value }))}
                  placeholder="Ex.: Centro → Empresa · 08:00"
                />
              </label>
              <div className={cx(styles, commonStyles, "field-grid-two")}>
                <label className={cx(styles, commonStyles, "form-field")}>
                  Sentido padrão *
                  <select
                    value={routeForm.sentido_padrao}
                    onChange={(event) =>
                      setRouteForm((prev) => ({ ...prev, sentido_padrao: event.target.value as OnibusSentido }))
                    }
                  >
                    <option value="ENTRADA">Entrada (ida para empresa)</option>
                    <option value="SAIDA">Saída (retorno)</option>
                  </select>
                </label>
                <label className={cx(styles, commonStyles, "form-field")}>
                  Horário previsto (HH:MM)
                  <input
                    type="time"
                    value={routeForm.horario_previsto}
                    onChange={(event) => setRouteForm((prev) => ({ ...prev, horario_previsto: event.target.value }))}
                  />
                </label>
              </div>
              <label className={cx(styles, commonStyles, "form-field")}>
                Distância da rota (km) *
                <input
                  type="text"
                  inputMode="decimal"
                  required
                  value={routeForm.distancia_km}
                  onChange={(event) => setRouteForm((prev) => ({ ...prev, distancia_km: event.target.value }))}
                  placeholder="Ex.: 18,5"
                />
                <small>Usada no painel da gestão para somar o KM planejado das viagens encerradas.</small>
              </label>
              <label className={cx(styles, commonStyles, "form-field")}>
                Pontos de parada (opcional)
                <textarea
                  maxLength={500}
                  value={routeForm.pontos}
                  onChange={(event) => setRouteForm((prev) => ({ ...prev, pontos: event.target.value }))}
                  placeholder="Ex.: Rodoviária, Centro, Trevo, Empresa"
                />
              </label>
              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => setRouteModal({ open: false, editing: null })}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className={cx(styles, commonStyles, "button button-primary")}
                  disabled={saving}
                >
                  {saving ? "Salvando..." : routeModal.editing ? "Salvar alterações" : "Cadastrar rota"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Terminal */}
      {terminalModal.open && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="terminal-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) setTerminalModal({ open: false, editing: null });
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>CADASTRO DE TERMINAL</p>
                <h2 id="terminal-modal-title">{terminalModal.editing ? "Editar terminal" : "Novo terminal"}</h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                disabled={saving}
                onClick={() => setTerminalModal({ open: false, editing: null })}
              >
                ×
              </button>
            </div>
            <form className={cx(styles, commonStyles, "modal-body")} onSubmit={(event) => void submitTerminal(event)}>
              {formError && <div className={cx(styles, commonStyles, "notice notice-error")}>{formError}</div>}
              <label className={cx(styles, commonStyles, "form-field")}>
                Apelido do aparelho *
                <input
                  type="text"
                  required
                  minLength={2}
                  maxLength={80}
                  value={terminalForm.apelido}
                  onChange={(event) => setTerminalForm((prev) => ({ ...prev, apelido: event.target.value }))}
                  placeholder="Ex.: Celular Ônibus 01 ou Celular Reserva"
                />
              </label>
              <label className={cx(styles, commonStyles, "form-field")}>
                Ônibus vinculado
                <select
                  value={terminalForm.id_veiculo}
                  onChange={(event) => setTerminalForm((prev) => ({ ...prev, id_veiculo: event.target.value }))}
                >
                  <option value="">Sem vínculo (aparelho reserva)</option>
                  {veiculos.map((bus) => (
                    <option key={bus.id_veiculo} value={String(bus.id_veiculo)}>
                      {bus.nome}{bus.placa ? ` · ${bus.placa}` : ""}{bus.ativo ? "" : " (inativo)"}
                    </option>
                  ))}
                </select>
                <small>O aparelho reserva pode ficar sem vínculo e ser associado ao ônibus quando necessário.</small>
              </label>
              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => setTerminalModal({ open: false, editing: null })}
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  className={cx(styles, commonStyles, "button button-primary")}
                  disabled={saving}
                >
                  {saving ? "Salvando..." : terminalModal.editing ? "Salvar alterações" : "Cadastrar terminal"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Código de Pareamento (exibição única) */}
      {pairingResult && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="pairing-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setPairingResult(null);
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>PAREAMENTO DO APARELHO</p>
                <h2 id="pairing-modal-title">{pairingResult.apelido}</h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                onClick={() => setPairingResult(null)}
              >
                ×
              </button>
            </div>
            <div className={cx(styles, commonStyles, "modal-body")}>
              {pairingCopyError && (
                <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">
                  {pairingCopyError}
                </div>
              )}
              <div className={cx(styles, commonStyles, "pairing-code-box")}>
                <span className={cx(styles, commonStyles, "pairing-meta")}>
                  {pairingResult.reutilizavel ?? true
                    ? "Código permanente do terminal"
                    : "Código de uso único"}
                </span>
                <div className={cx(styles, commonStyles, "pairing-code-value")}>
                  {pairingResult.codigo_pareamento}
                </div>
                <span className={cx(styles, commonStyles, "pairing-meta")}>
                  {pairingResult.expira_em
                    ? `Válido até ${formatApiDateTime(pairingResult.expira_em)}`
                    : pairingResult.reutilizavel ?? true
                      ? "Sem expiração · reutilizável até gerar um novo código"
                      : "Sem expiração · uso único"}
                </span>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => void copyPairingCode()}
                >
                  {copiedCode ? "Código copiado" : "Copiar código"}
                </button>
              </div>
              <div className={cx(styles, commonStyles, "info-box")}>
                {pairingResult.expira_em
                  ? "Este código é exibido apenas uma vez e salvo somente como hash no servidor. Digite-o na tela de pareamento do celular do ônibus dentro do prazo de validade."
                  : "Este código é exibido apenas uma vez e salvo somente como hash no servidor. Anote ou envie ao responsável pelo aparelho: ele não expira e pode ser usado novamente até você gerar um novo código ou desativar o terminal."}
              </div>
              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-primary")}
                  onClick={() => setPairingResult(null)}
                >
                  Concluir
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal confirmação de inativação / desativação */}
      {toggleTarget && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="toggle-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) setToggleTarget(null);
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>CONFIRMAÇÃO</p>
                <h2 id="toggle-modal-title">
                  {toggleTarget.nextActive ? "Reativar cadastro" : "Inativar cadastro"}
                </h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                disabled={saving}
                onClick={() => setToggleTarget(null)}
              >
                ×
              </button>
            </div>
            <div className={cx(styles, commonStyles, "modal-body")}>
              {toggleTarget.kind === "terminal" && !toggleTarget.nextActive ? (
                <div className={cx(styles, commonStyles, "warning-box")}>
                  <strong>Acesso do aparelho revogado imediatamente</strong>
                  Ao desativar "{toggleTarget.item.apelido}", o token de autenticação do celular e qualquer código de pareamento pendente são revogados na hora. Use esta ação em caso de perda, furto ou troca do aparelho.
                </div>
              ) : (
                <p style={{ margin: 0, fontSize: "13px", color: "var(--ink)" }}>
                  Confirmar a {toggleTarget.nextActive ? "reativação" : "inativação"} de{" "}
                  <strong>
                    {toggleTarget.kind === "terminal"
                      ? toggleTarget.item.apelido
                      : toggleTarget.item.nome}
                  </strong>
                  ? O histórico de viagens anteriores permanece preservado.
                </p>
              )}
              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => setToggleTarget(null)}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, `button ${toggleTarget.nextActive ? "button-primary" : "button-danger"}`)}
                  disabled={saving}
                  onClick={() => void confirmToggle()}
                >
                  {saving ? "Processando..." : toggleTarget.nextActive ? "Reativar" : "Confirmar"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal Definir/Alterar PIN Universal de Cadastro de Motorista */}
      {universalPinModalOpen && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="universal-pin-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) closeUniversalPinModal();
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>CADASTRO NO TERMINAL</p>
                <h2 id="universal-pin-modal-title">
                  {universalPinStatus?.configurado ? "Alterar PIN universal" : "Definir PIN universal"}
                </h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                disabled={saving}
                onClick={closeUniversalPinModal}
              >
                ×
              </button>
            </div>
            {savedUniversalPin ? (
              <div className={cx(styles, commonStyles, "modal-body")}>
                {universalPinError && (
                  <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">
                    {universalPinError}
                  </div>
                )}
                <div className={cx(styles, commonStyles, "pairing-code-box")}>
                  <span className={cx(styles, commonStyles, "pairing-meta")}>PIN universal salvo (exibição única)</span>
                  <div className={cx(styles, commonStyles, "pairing-code-value")}>{savedUniversalPin}</div>
                  <span className={cx(styles, commonStyles, "pairing-meta")}>
                    Autoriza o cadastro de novos motoristas no terminal do ônibus
                  </span>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-secondary")}
                    onClick={() => void handleCopySavedUniversalPin()}
                  >
                    {copiedUniversalPin ? "PIN copiado" : "Copiar PIN"}
                  </button>
                </div>
                <div className={cx(styles, commonStyles, "info-box")}>
                  Este PIN é exibido apenas agora e fica salvo somente como hash Argon2 no servidor. Guarde ou compartilhe apenas com quem autoriza cadastros; se precisar trocar ou esquecer, defina um novo PIN aqui.
                </div>
                <div className={cx(styles, commonStyles, "modal-actions")}>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-primary")}
                    onClick={closeUniversalPinModal}
                  >
                    Concluir
                  </button>
                </div>
              </div>
            ) : (
              <form
                className={cx(styles, commonStyles, "modal-body")}
                onSubmit={(event) => void submitUniversalPin(event)}
              >
                {universalPinError && (
                  <div className={cx(styles, commonStyles, "notice notice-error")}>{universalPinError}</div>
                )}
                <div className={cx(styles, commonStyles, "info-box")}>
                  Este PIN autoriza cadastrar um novo motorista diretamente pelo aplicativo do ônibus. Por segurança,
                  apenas o hash Argon2 é gravado no servidor; guarde ou compartilhe apenas com quem deve autorizar novos
                  cadastros.
                </div>
                <div className={cx(styles, commonStyles, "field-grid-two")}>
                  <label className={cx(styles, commonStyles, "form-field")}>
                    PIN universal (6 a 8 dígitos) *
                    <PinInput
                      autoComplete="new-password"
                      required
                      minLength={6}
                      maxLength={8}
                      visible={universalPinVisible}
                      onToggleVisible={() => setUniversalPinVisible((prev) => !prev)}
                      value={universalPinValue}
                      onChange={setUniversalPinValue}
                      placeholder="Somente números"
                    />
                  </label>
                  <label className={cx(styles, commonStyles, "form-field")}>
                    Confirmar PIN universal *
                    <PinInput
                      autoComplete="new-password"
                      required
                      minLength={6}
                      maxLength={8}
                      visible={universalPinVisible}
                      onToggleVisible={() => setUniversalPinVisible((prev) => !prev)}
                      value={universalPinConfirm}
                      onChange={setUniversalPinConfirm}
                      placeholder="Repita o PIN"
                    />
                  </label>
                </div>
                <div className={cx(styles, commonStyles, "modal-actions")}>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-secondary")}
                    style={{ marginRight: "auto" }}
                    disabled={saving}
                    onClick={handleGenerateUniversalPin}
                  >
                    Gerar PIN (6 dígitos)
                  </button>
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-secondary")}
                    onClick={closeUniversalPinModal}
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    className={cx(styles, commonStyles, "button button-primary")}
                    disabled={saving}
                  >
                    {saving ? "Salvando..." : "Salvar PIN universal"}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Modal Confirmar Desativação do PIN Universal */}
      {confirmClearUniversalPin && (
        <div
          className={cx(styles, commonStyles, "modal-backdrop")}
          role="dialog"
          aria-modal="true"
          aria-labelledby="clear-universal-pin-modal-title"
          onClick={(e) => {
            if (e.target === e.currentTarget && !saving) setConfirmClearUniversalPin(false);
          }}
        >
          <div className={cx(styles, commonStyles, "modal-card")}>
            <div className={cx(styles, commonStyles, "modal-header")}>
              <div>
                <p className={cx(styles, commonStyles, "modal-kicker")}>CONFIRMAÇÃO</p>
                <h2 id="clear-universal-pin-modal-title">Desativar PIN universal</h2>
              </div>
              <button
                type="button"
                className={cx(styles, commonStyles, "modal-close")}
                aria-label="Fechar"
                disabled={saving}
                onClick={() => setConfirmClearUniversalPin(false)}
              >
                ×
              </button>
            </div>
            <div className={cx(styles, commonStyles, "modal-body")}>
              <div className={cx(styles, commonStyles, "warning-box")}>
                Ao desativar o PIN universal, nenhum aparelho conseguirá cadastrar novos motoristas até que um novo PIN
                seja configurado pelo RH. Motoristas já cadastrados continuam entrando normalmente.
              </div>
              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => setConfirmClearUniversalPin(false)}
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-danger")}
                  disabled={saving}
                  onClick={() => void handleConfirmClearUniversalPin()}
                >
                  {saving ? "Desativando..." : "Desativar PIN universal"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
