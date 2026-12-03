import { useCallback, useEffect, useRef, useState } from "react";
import styles from "../pages/OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { onibusApi } from "../api";
import {
  analyzeVideoFrame,
  captureTwoConsecutiveReadings,
  ensureFaceModelsLoaded,
  FACE_MODEL_VERSION,
  startFrontCamera,
  stopCameraStream,
} from "../faceEngine";
import type { FaceFrameAnalysis } from "../faceEngine";
import type { OnibusBiometriaTesteResponse, OnibusPessoa } from "../types";

type Props = {
  pessoa: OnibusPessoa;
  onClose: () => void;
  onUpdated: (updated: OnibusPessoa, message: string) => void;
};

type ModalStep = "LGPD" | "CAPTURE" | "TEST";

type CapturedSample = {
  label: string;
  descriptor: number[];
  score: number;
};

const CAPTURE_PROMPTS = [
  "1. Olhe de frente para a câmera",
  "2. Vire levemente para a esquerda",
  "3. Vire levemente para a direita",
  "4. Erga levemente o queixo",
  "5. Olhe de frente (expressão natural)",
];

const DEFAULT_LGPD_VERSION = "v1.0";

export function BiometriaModal({ pessoa, onClose, onUpdated }: Props) {
  const [step, setStep] = useState<ModalStep>("LGPD");
  const [lgpdVersion, setLgpdVersion] = useState(pessoa.termo_lgpd_versao ?? DEFAULT_LGPD_VERSION);
  const [lgpdAccepted, setLgpdAccepted] = useState(Boolean(pessoa.termo_lgpd_versao));

  const [cameraReady, setCameraReady] = useState(false);
  const [loadingModelsMsg, setLoadingModelsMsg] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const [liveQuality, setLiveQuality] = useState<FaceFrameAnalysis | null>(null);
  const [samples, setSamples] = useState<CapturedSample[]>([]);

  const [testing, setTesting] = useState(false);
  const [testProgress, setTestProgress] = useState("");
  const [testResult, setTestResult] = useState<OnibusBiometriaTesteResponse | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);

  const shutdownCamera = useCallback(() => {
    testAbortRef.current?.abort();
    testAbortRef.current = null;
    stopCameraStream(streamRef.current, videoRef.current);
    streamRef.current = null;
    setCameraReady(false);
  }, []);

  useEffect(() => {
    return () => shutdownCamera();
  }, [shutdownCamera]);

  // Liga câmera e carrega modelos locais quando entra em CAPTURE ou TEST
  useEffect(() => {
    if (step !== "CAPTURE" && step !== "TEST") {
      shutdownCamera();
      return;
    }

    let cancelled = false;
    const init = async () => {
      setError("");
      try {
        setLoadingModelsMsg("Carregando modelos faciais locais...");
        await ensureFaceModelsLoaded((stage) => {
          if (!cancelled) setLoadingModelsMsg(stage);
        });
        if (cancelled) return;
        setLoadingModelsMsg("");

        if (!streamRef.current && videoRef.current) {
          const stream = await startFrontCamera(videoRef.current);
          if (cancelled) {
            stopCameraStream(stream, videoRef.current);
            return;
          }
          streamRef.current = stream;
          setCameraReady(true);
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setLoadingModelsMsg("");
          setError(err instanceof Error ? err.message : "Erro ao iniciar câmera ou modelos faciais.");
        }
      }
    };
    void init();

    return () => {
      cancelled = true;
    };
  }, [step, shutdownCamera]);

  // Loop de checagem de qualidade em tempo real durante a captura
  useEffect(() => {
    if (step !== "CAPTURE" || !cameraReady || loadingModelsMsg) return;
    let active = true;
    let timerId: number | null = null;

    const tick = async () => {
      if (!active || !videoRef.current) return;
      try {
        const analysis = await analyzeVideoFrame(videoRef.current);
        if (active) setLiveQuality(analysis);
      } catch {
        // Ignora erro transitório de frame
      }
      if (active) {
        timerId = window.setTimeout(() => void tick(), 260);
      }
    };
    void tick();

    return () => {
      active = false;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [step, cameraReady, loadingModelsMsg]);

  const handleStartCapture = () => {
    setError("");
    if (lgpdVersion.trim().length < 2) {
      setError("Informe a versão do termo LGPD (ex.: v1.0).");
      return;
    }
    if (!lgpdAccepted) {
      setError("Confirme a ciência/assinatura do termo LGPD antes de capturar o rosto.");
      return;
    }
    setSamples([]);
    setTestResult(null);
    setStep("CAPTURE");
  };

  const handleCaptureSample = () => {
    if (!liveQuality || liveQuality.status !== "OK" || !liveQuality.descriptor || liveQuality.score === null) {
      return;
    }
    if (samples.length >= 5) return;
    const prompt = CAPTURE_PROMPTS[samples.length] ?? `Amostra ${samples.length + 1}`;
    setSamples((prev) => [
      ...prev,
      {
        label: prompt,
        descriptor: liveQuality.descriptor!,
        score: Number(liveQuality.score!.toFixed(3)),
      },
    ]);
  };

  const handleSaveBiometry = async () => {
    if (samples.length < 3) {
      setError("Capture pelo menos 3 amostras (recomendado 5) antes de salvar.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const updated = await onibusApi.upsertBiometria(pessoa.id_pessoa, {
        vetores: samples.map((s) => s.descriptor),
        qualidade: samples.map((s) => s.score),
        versao_modelo: FACE_MODEL_VERSION,
        termo_lgpd_versao: lgpdVersion.trim(),
      });
      onUpdated(updated, `Biometria de "${updated.nome_completo}" salva (${samples.length} vetores).`);
      setTestResult(null);
      setStep("TEST");
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleRunTest = async () => {
    if (!videoRef.current || !cameraReady) return;
    setTesting(true);
    setError("");
    setTestResult(null);
    setTestProgress("Olhe para a câmera...");
    const controller = new AbortController();
    testAbortRef.current = controller;
    try {
      const captured = await captureTwoConsecutiveReadings(videoRef.current, {
        timeoutMs: 8000,
        signal: controller.signal,
        onProgress: ({ message, secondsLeft }) => {
          setTestProgress(`${message} (${secondsLeft}s)`);
        },
      });
      setTestProgress("Comparando com os cadastros no servidor...");
      const result = await onibusApi.testBiometria(pessoa.id_pessoa, {
        leituras: captured.leituras,
        versao_modelo: FACE_MODEL_VERSION,
      });
      setTestResult(result);
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setError(messageFromApiError(err));
      }
    } finally {
      setTesting(false);
      setTestProgress("");
      testAbortRef.current = null;
    }
  };

  const handleRefuse = async () => {
    setError("");
    if (lgpdVersion.trim().length < 2) {
      setError("Informe a versão do termo LGPD para registrar a recusa.");
      return;
    }
    setSaving(true);
    try {
      const updated = await onibusApi.refuseBiometria(pessoa.id_pessoa, {
        termo_lgpd_versao: lgpdVersion.trim(),
      });
      onUpdated(
        updated,
        `Recusa de biometria registrada para "${updated.nome_completo}". O embarque será registrado manualmente pela supervisão.`,
      );
      shutdownCamera();
      onClose();
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteBiometry = async () => {
    setSaving(true);
    setError("");
    try {
      const updated = await onibusApi.deleteBiometria(pessoa.id_pessoa);
      onUpdated(updated, `Vetores biométricos de "${updated.nome_completo}" excluídos fisicamente.`);
      setConfirmDelete(false);
      shutdownCamera();
      onClose();
    } catch (err: unknown) {
      setError(messageFromApiError(err));
    } finally {
      setSaving(false);
    }
  };

  const nextPrompt = CAPTURE_PROMPTS[samples.length] ?? "5 amostras completas — pronto para salvar";

  return (
    <div
      className={cx(styles, commonStyles, "modal-backdrop")}
      role="dialog"
      aria-modal="true"
      aria-labelledby="biometry-modal-title"
    >
      <div className={cx(styles, commonStyles, "modal-card modal-card-wide")}>
        <div className={cx(styles, commonStyles, "modal-header")}>
          <div>
            <p className={cx(styles, commonStyles, "modal-kicker")}>BIOMETRIA FACIAL · LGPD</p>
            <h2 id="biometry-modal-title">
              {pessoa.nome_completo} ({pessoa.matricula})
            </h2>
          </div>
          <button
            type="button"
            className={cx(styles, commonStyles, "modal-close")}
            aria-label="Fechar"
            onClick={() => {
              shutdownCamera();
              onClose();
            }}
          >
            ×
          </button>
        </div>

        <div className={cx(styles, commonStyles, "modal-body")}>
          {error && <div className={cx(styles, commonStyles, "notice notice-error")}>{error}</div>}

          {step === "LGPD" && (
            <>
              <div className={cx(styles, commonStyles, "info-box")}>
                <strong>Situação atual:</strong>{" "}
                {pessoa.biometria_situacao === "CADASTRADA"
                  ? `Biometria cadastrada (${pessoa.quantidade_templates} vetores · Termo ${pessoa.termo_lgpd_versao ?? "—"}). Um novo cadastro substitui os vetores anteriores.`
                  : pessoa.biometria_situacao === "RECUSADA"
                    ? `Biometria recusada (Termo ${pessoa.termo_lgpd_versao ?? "—"}). A pessoa embarca normalmente com registro manual da supervisão.`
                    : "Biometria pendente. Nenhuma foto do cadastro é salva — apenas os vetores matemáticos criptografados."}
              </div>

              <label className={cx(styles, commonStyles, "form-field")}>
                Versão do termo LGPD *
                <input
                  type="text"
                  minLength={2}
                  maxLength={20}
                  value={lgpdVersion}
                  onChange={(event) => setLgpdVersion(event.target.value)}
                  placeholder="Ex.: v1.0"
                />
                <small>Registre a versão numerada do termo assinado/aprovado pelo Jurídico.</small>
              </label>

              <label className={cx(styles, commonStyles, "checkbox-option")}>
                <input
                  type="checkbox"
                  checked={lgpdAccepted}
                  onChange={(event) => setLgpdAccepted(event.target.checked)}
                />
                Confirmo a ciência/assinatura do titular para o termo LGPD acima (apenas vetores criptografados, sem guardar fotos de cadastro).
              </label>

              {confirmDelete && (
                <div className={cx(styles, commonStyles, "warning-box")}>
                  <strong>Excluir vetores biométricos?</strong>
                  Os {pessoa.quantidade_templates} vetores de "{pessoa.nome_completo}" serão apagados definitivamente do banco e a situação voltará para pendente.
                  <div style={{ display: "flex", gap: "8px", marginTop: "10px" }}>
                    <button
                      type="button"
                      className={cx(styles, commonStyles, "button button-danger")}
                      disabled={saving}
                      onClick={() => void handleDeleteBiometry()}
                    >
                      {saving ? "Excluindo..." : "Confirmar exclusão"}
                    </button>
                    <button
                      type="button"
                      className={cx(styles, commonStyles, "button button-secondary")}
                      onClick={() => setConfirmDelete(false)}
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
              )}

              <div className={cx(styles, commonStyles, "modal-actions")}>
                {pessoa.quantidade_templates > 0 && !confirmDelete && (
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "table-action table-action-danger")}
                    style={{ marginRight: "auto" }}
                    onClick={() => setConfirmDelete(true)}
                  >
                    Excluir biometria
                  </button>
                )}
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  disabled={saving}
                  onClick={() => void handleRefuse()}
                >
                  Registrar recusa
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-primary")}
                  disabled={saving}
                  onClick={handleStartCapture}
                >
                  Iniciar captura facial
                </button>
              </div>
            </>
          )}

          {step === "CAPTURE" && (
            <>
              <div className={cx(styles, commonStyles, "bio-capture-grid")}>
                <div className={cx(styles, commonStyles, "bio-camera-box")}>
                  <video ref={videoRef} className={cx(styles, commonStyles, "bio-video")} autoPlay muted playsInline />
                  <div
                    className={cx(
                      styles,
                      commonStyles,
                      `bio-oval${
                        liveQuality?.status === "OK"
                          ? " bio-oval-ok"
                          : liveQuality && liveQuality.status !== "SEM_ROSTO"
                            ? " bio-oval-warn"
                            : ""
                      }`,
                    )}
                    aria-hidden="true"
                  />
                  {loadingModelsMsg && (
                    <div className={cx(styles, commonStyles, "bio-camera-overlay")}>
                      <span className={cx(styles, commonStyles, "spinner")} />
                      <span>{loadingModelsMsg}</span>
                    </div>
                  )}
                </div>

                <div className={cx(styles, commonStyles, "bio-side-panel")}>
                  <div>
                    <span className={cx(styles, commonStyles, "summary-label")}>Orientação atual</span>
                    <p className={cx(styles, commonStyles, "bio-prompt-title")}>{nextPrompt}</p>
                    <p
                      className={cx(
                        styles,
                        commonStyles,
                        `bio-quality-msg${liveQuality?.status === "OK" ? " bio-quality-ok" : ""}`,
                      )}
                    >
                      {loadingModelsMsg
                        ? "Preparando modelos locais..."
                        : liveQuality
                          ? `${liveQuality.message}${liveQuality.score !== null ? ` (confiança ${Math.round(liveQuality.score * 100)}%)` : ""}`
                          : "Iniciando câmera..."}
                    </p>
                  </div>

                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-primary button-full")}
                    disabled={
                      !cameraReady
                      || Boolean(loadingModelsMsg)
                      || liveQuality?.status !== "OK"
                      || samples.length >= 5
                    }
                    onClick={handleCaptureSample}
                  >
                    {samples.length >= 5
                      ? "5 de 5 amostras capturadas"
                      : `Capturar amostra (${samples.length}/5)`}
                  </button>

                  <div className={cx(styles, commonStyles, "bio-samples-box")}>
                    <div className={cx(styles, commonStyles, "bio-samples-header")}>
                      <strong>Amostras capturadas ({samples.length}/5)</strong>
                      {samples.length > 0 && (
                        <button
                          type="button"
                          className={cx(styles, commonStyles, "table-action")}
                          onClick={() => setSamples([])}
                        >
                          Limpar
                        </button>
                      )}
                    </div>
                    {samples.length === 0 ? (
                      <p className={cx(styles, commonStyles, "subtext")}>
                        Capture entre 3 e 5 amostras (recomendado 5 para maior precisão no ônibus).
                      </p>
                    ) : (
                      <ul className={cx(styles, commonStyles, "bio-samples-list")}>
                        {samples.map((sample, idx) => (
                          <li key={idx}>
                            <span>{sample.label}</span>
                            <span className={cx(styles, commonStyles, "tag tag-active")}>
                              {Math.round(sample.score * 100)}%
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>

              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  onClick={() => setStep("LGPD")}
                >
                  Voltar
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-primary")}
                  disabled={saving || samples.length < 3}
                  onClick={() => void handleSaveBiometry()}
                >
                  {saving ? "Salvando vetores..." : `Salvar ${samples.length} vetores e testar`}
                </button>
              </div>
            </>
          )}

          {step === "TEST" && (
            <>
              <div className={cx(styles, commonStyles, "bio-capture-grid")}>
                <div className={cx(styles, commonStyles, "bio-camera-box")}>
                  <video ref={videoRef} className={cx(styles, commonStyles, "bio-video")} autoPlay muted playsInline />
                  <div
                    className={cx(
                      styles,
                      commonStyles,
                      `bio-oval${testResult?.corresponde_a_pessoa ? " bio-oval-ok" : ""}`,
                    )}
                    aria-hidden="true"
                  />
                </div>

                <div className={cx(styles, commonStyles, "bio-side-panel")}>
                  <div>
                    <span className={cx(styles, commonStyles, "summary-label")}>Teste imediato (1:N real)</span>
                    <p className={cx(styles, commonStyles, "bio-prompt-title")}>
                      Peça para {pessoa.nome_completo.split(" ")[0]} olhar para a câmera
                    </p>
                    <p className={cx(styles, commonStyles, "subtext")}>
                      O sistema fará 2 leituras consecutivas e comparará no servidor contra todos os cadastros ativos (sem registrar embarque).
                    </p>
                  </div>

                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-primary button-full")}
                    disabled={!cameraReady || testing}
                    onClick={() => void handleRunTest()}
                  >
                    {testing ? testProgress || "Lendo rosto..." : "Testar reconhecimento agora"}
                  </button>

                  {testResult && (
                    <div
                      className={cx(
                        styles,
                        commonStyles,
                        testResult.corresponde_a_pessoa ? "notice notice-success" : "warning-box",
                      )}
                    >
                      <div>
                        <strong>{testResult.mensagem}</strong>
                        <span className={cx(styles, commonStyles, "subtext")}>
                          Status: {testResult.status}
                          {testResult.distancia_melhor !== null
                            ? ` · distância ${testResult.distancia_melhor.toFixed(3)}`
                            : ""}
                          {testResult.distancia_segunda !== null
                            ? ` · 2º mais próximo ${testResult.distancia_segunda.toFixed(3)}`
                            : ""}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  disabled={testing}
                  onClick={() => {
                    setSamples([]);
                    setTestResult(null);
                    setStep("CAPTURE");
                  }}
                >
                  Recadastrar amostras
                </button>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-primary")}
                  onClick={() => {
                    shutdownCamera();
                    onClose();
                  }}
                >
                  Concluir
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
