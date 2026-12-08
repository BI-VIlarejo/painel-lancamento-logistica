import { useCallback, useEffect, useRef, useState } from "react";
import styles from "../pages/OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { messageFromApiError } from "../../../shared/api/apiError";
import { onibusApi } from "../api";
import {
  captureTwoConsecutiveReadings,
  ensureFaceModelsLoaded,
  FACE_MODEL_VERSION,
  runAutoEnrollmentLoop,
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
  const [capturingSample, setCapturingSample] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const [liveQuality, setLiveQuality] = useState<FaceFrameAnalysis | null>(null);
  const [samples, setSamples] = useState<CapturedSample[]>([]);
  const [captureSessionKey, setCaptureSessionKey] = useState(0);

  const [testing, setTesting] = useState(false);
  const [testProgress, setTestProgress] = useState("");
  const [testResult, setTestResult] = useState<OnibusBiometriaTesteResponse | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);
  const samplesRef = useRef<CapturedSample[]>([]);
  const autoSaveTriggeredRef = useRef(false);

  samplesRef.current = samples;

  const shutdownCamera = useCallback(() => {
    testAbortRef.current?.abort();
    testAbortRef.current = null;
    stopCameraStream(streamRef.current, videoRef.current);
    streamRef.current = null;
    setCameraReady(false);
  }, []);

  useEffect(() => {
    // Pré-carrega os modelos faciais em segundo plano já na tela do termo LGPD.
    void ensureFaceModelsLoaded().catch(() => undefined);
    return () => shutdownCamera();
  }, [shutdownCamera]);

  // Liga câmera imediatamente em paralelo com os modelos locais ao entrar em CAPTURE ou TEST
  useEffect(() => {
    if (step !== "CAPTURE" && step !== "TEST") {
      shutdownCamera();
      return;
    }

    let cancelled = false;
    setError("");

    const startCameraTask = async () => {
      const video = videoRef.current;
      if (!video) return;
      if (streamRef.current) {
        const hasLive = streamRef.current.getVideoTracks().some((t) => t.readyState === "live");
        if (hasLive) {
          if (video.srcObject !== streamRef.current) {
            video.srcObject = streamRef.current;
            video.muted = true;
            video.playsInline = true;
            await video.play().catch(() => undefined);
          }
          if (!cancelled) setCameraReady(true);
          return;
        }
        stopCameraStream(streamRef.current, video);
        streamRef.current = null;
      }
      const stream = await startFrontCamera(video);
      if (cancelled) {
        stopCameraStream(stream, video);
        return;
      }
      streamRef.current = stream;
      setCameraReady(true);
    };

    const loadModelsTask = async () => {
      setLoadingModelsMsg("Preparando reconhecimento facial...");
      await ensureFaceModelsLoaded((stage) => {
        if (!cancelled) setLoadingModelsMsg(stage);
      });
      if (!cancelled) setLoadingModelsMsg("");
    };

    void Promise.all([startCameraTask(), loadModelsTask()]).catch((err: unknown) => {
      if (!cancelled) {
        setLoadingModelsMsg("");
        setError(err instanceof Error ? err.message : "Erro ao iniciar câmera ou modelos faciais.");
      }
    });

    return () => {
      cancelled = true;
    };
  }, [step, shutdownCamera]);

  // Captura automática cadenciada das 5 amostras (detector leve -> ResNet só quando está OK)
  useEffect(() => {
    if (step !== "CAPTURE" || !cameraReady || loadingModelsMsg || saving) return;
    if (samplesRef.current.length >= 5) return;
    const video = videoRef.current;
    if (!video) return;

    const controller = new AbortController();
    void runAutoEnrollmentLoop(video, {
      targetCount: 5,
      initialCount: samplesRef.current.length,
      captureIntervalMs: 850,
      signal: controller.signal,
      onQuality: (analysis) => {
        if (!controller.signal.aborted) {
          setLiveQuality(analysis);
        }
      },
      onExtracting: (extracting) => {
        if (!controller.signal.aborted) {
          setCapturingSample(extracting);
        }
      },
      onSampleCaptured: (sample) => {
        if (controller.signal.aborted) return;
        setError("");
        setSamples((prev) => {
          if (prev.length >= 5) return prev;
          const prompt = CAPTURE_PROMPTS[prev.length] ?? `Amostra ${prev.length + 1}`;
          return [
            ...prev,
            {
              label: prompt,
              descriptor: sample.descriptor,
              score: sample.score,
            },
          ];
        });
      },
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : "Não foi possível capturar o vetor facial.");
      }
    });

    return () => {
      controller.abort();
      setCapturingSample(false);
    };
  }, [step, cameraReady, loadingModelsMsg, saving, captureSessionKey]);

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
    autoSaveTriggeredRef.current = false;
    setSamples([]);
    setTestResult(null);
    setLiveQuality(null);
    setCaptureSessionKey((prev) => prev + 1);
    setStep("CAPTURE");
  };

  const handleRestartCapture = () => {
    autoSaveTriggeredRef.current = false;
    setSamples([]);
    setLiveQuality(null);
    setError("");
    setCaptureSessionKey((prev) => prev + 1);
  };

  const handleSaveBiometry = useCallback(
    async (samplesOverride?: CapturedSample[]) => {
      const list = samplesOverride ?? samplesRef.current;
      if (list.length < 3) {
        setError("Aguarde pelo menos 3 amostras automáticas (recomendado 5) antes de salvar.");
        return;
      }
      setSaving(true);
      setError("");
      try {
        const updated = await onibusApi.upsertBiometria(pessoa.id_pessoa, {
          vetores: list.map((s) => s.descriptor),
          qualidade: list.map((s) => s.score),
          versao_modelo: FACE_MODEL_VERSION,
          termo_lgpd_versao: lgpdVersion.trim(),
        });
        onUpdated(updated, `Biometria de "${updated.nome_completo}" salva (${list.length} vetores).`);
        setTestResult(null);
        setStep("TEST");
      } catch (err: unknown) {
        setError(messageFromApiError(err));
      } finally {
        setSaving(false);
      }
    },
    [lgpdVersion, onUpdated, pessoa.id_pessoa],
  );

  // Salva automaticamente ao completar 5/5 fotos sem exigir clique adicional
  useEffect(() => {
    if (step !== "CAPTURE" || samples.length < 5 || saving || autoSaveTriggeredRef.current) {
      return;
    }
    autoSaveTriggeredRef.current = true;
    void handleSaveBiometry(samples);
  }, [step, samples, saving, handleSaveBiometry]);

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

  const currentPoseShort =
    CAPTURE_PROMPTS[samples.length]?.replace(/^\d+\.\s*/, "")
    ?? (saving ? "Salvando biometria..." : "5 amostras concluídas");
  const isCaptureDone = samples.length >= 5;
  const isFaceOk = !isCaptureDone && !loadingModelsMsg && liveQuality?.status === "OK";
  const isFaceWarn =
    !isCaptureDone && !loadingModelsMsg && Boolean(liveQuality && liveQuality.status !== "OK" && liveQuality.status !== "SEM_ROSTO");

  const captureStatusMessage = loadingModelsMsg
    ? "Preparando modelos locais..."
    : saving
      ? "Salvando 5 vetores biométricos..."
      : capturingSample
        ? `Capturando amostra ${Math.min(samples.length + 1, 5)}/5...`
        : isCaptureDone
          ? "5 amostras capturadas! Salvando automaticamente..."
          : !cameraReady
            ? "Iniciando câmera..."
            : !liveQuality
              ? "Encaixe o rosto dentro do oval"
              : liveQuality.status === "OK"
                ? `Captura automática ativa (${samples.length}/5)...`
                : liveQuality.message;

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
                        isFaceOk || isCaptureDone
                          ? " bio-oval-ok"
                          : isFaceWarn
                            ? " bio-oval-warn"
                            : ""
                      }`,
                    )}
                    aria-hidden="true"
                  />
                  {cameraReady && (
                    <>
                      <div className={cx(styles, commonStyles, "bio-hud-top")}>
                        <span className={cx(styles, commonStyles, "bio-hud-pill")}>
                          {isCaptureDone
                            ? saving
                              ? "5/5 · Salvando..."
                              : "5/5 concluído"
                            : `Auto ${samples.length}/5 · ${currentPoseShort}`}
                        </span>
                      </div>
                      <div className={cx(styles, commonStyles, "bio-hud-bottom")}>
                        <span
                          className={cx(
                            styles,
                            commonStyles,
                            `bio-hud-pill bio-hud-status${
                              isFaceOk || isCaptureDone
                                ? " bio-hud-status-ok"
                                : isFaceWarn
                                  ? " bio-hud-status-warn"
                                  : ""
                            }`,
                          )}
                        >
                          {captureStatusMessage}
                        </span>
                      </div>
                    </>
                  )}
                  {!cameraReady && (
                    <div className={cx(styles, commonStyles, "bio-camera-overlay")}>
                      <span className={cx(styles, commonStyles, "spinner")} />
                      <span>Iniciando câmera...</span>
                    </div>
                  )}
                </div>

                <div className={cx(styles, commonStyles, "bio-side-panel")}>
                  <div
                    className={cx(
                      styles,
                      commonStyles,
                      `bio-guide-card${
                        isFaceOk || isCaptureDone
                          ? " bio-guide-card-ok"
                          : isFaceWarn
                            ? " bio-guide-card-warn"
                            : ""
                      }`,
                    )}
                  >
                    <span className={cx(styles, commonStyles, "bio-step-badge")}>
                      {isCaptureDone ? "Pronto para salvar" : `Passo ${samples.length + 1} de 5`}
                    </span>
                    <p className={cx(styles, commonStyles, "bio-prompt-title")}>
                      {isCaptureDone ? "5 amostras completas!" : currentPoseShort}
                    </p>
                    <p
                      className={cx(
                        styles,
                        commonStyles,
                        `bio-quality-msg${
                          isFaceOk || isCaptureDone
                            ? " bio-quality-ok"
                            : isFaceWarn
                              ? ""
                              : " bio-quality-neutral"
                        }`,
                      )}
                    >
                      {captureStatusMessage}
                    </p>
                    <div className={cx(styles, commonStyles, "bio-progress-dots")} aria-label={`${samples.length} de 5 amostras`}>
                      {[0, 1, 2, 3, 4].map((idx) => (
                        <span
                          key={idx}
                          className={cx(
                            styles,
                            commonStyles,
                            `bio-progress-dot${
                              idx < samples.length
                                ? " bio-progress-dot-done"
                                : idx === samples.length && isFaceOk
                                  ? " bio-progress-dot-active"
                                  : ""
                            }`,
                          )}
                        />
                      ))}
                    </div>
                  </div>

                  <div className={cx(styles, commonStyles, "bio-samples-box")}>
                    <div className={cx(styles, commonStyles, "bio-samples-header")}>
                      <strong>Amostras automáticas ({samples.length}/5)</strong>
                      {samples.length > 0 && (
                        <button
                          type="button"
                          className={cx(styles, commonStyles, "table-action")}
                          disabled={saving}
                          onClick={handleRestartCapture}
                        >
                          Refazer
                        </button>
                      )}
                    </div>
                    {samples.length === 0 ? (
                      <p className={cx(styles, commonStyles, "subtext")}>
                        As 5 fotos são capturadas sozinhas em sequência assim que o rosto fica bem enquadrado.
                      </p>
                    ) : (
                      <ul className={cx(styles, commonStyles, "bio-samples-list")}>
                        {samples.map((sample, idx) => (
                          <li key={idx}>
                            <span>{sample.label}</span>
                            <span className={cx(styles, commonStyles, "tag tag-active")}>
                              Capturada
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
                  onClick={() => {
                    autoSaveTriggeredRef.current = true;
                    void handleSaveBiometry();
                  }}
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
                      `bio-oval${
                        testResult?.corresponde_a_pessoa
                          ? " bio-oval-ok"
                          : testResult
                            ? " bio-oval-warn"
                            : ""
                      }`,
                    )}
                    aria-hidden="true"
                  />
                  {cameraReady && (
                    <>
                      <div className={cx(styles, commonStyles, "bio-hud-top")}>
                        <span className={cx(styles, commonStyles, "bio-hud-pill")}>
                          Teste imediato · Olhe de frente
                        </span>
                      </div>
                      <div className={cx(styles, commonStyles, "bio-hud-bottom")}>
                        <span
                          className={cx(
                            styles,
                            commonStyles,
                            `bio-hud-pill bio-hud-status${
                              testResult?.corresponde_a_pessoa
                                ? " bio-hud-status-ok"
                                : testResult
                                  ? " bio-hud-status-warn"
                                  : ""
                            }`,
                          )}
                        >
                          {testing
                            ? testProgress || "Lendo rosto..."
                            : testResult
                              ? testResult.corresponde_a_pessoa
                                ? "Reconhecido com sucesso!"
                                : "Não reconhecido — ajuste a luz e tente de novo"
                              : "Encaixe o rosto no oval e clique em Testar"}
                        </span>
                      </div>
                    </>
                  )}
                  {!cameraReady && (
                    <div className={cx(styles, commonStyles, "bio-camera-overlay")}>
                      <span className={cx(styles, commonStyles, "spinner")} />
                      <span>Iniciando câmera...</span>
                    </div>
                  )}
                </div>

                <div className={cx(styles, commonStyles, "bio-side-panel")}>
                  <div
                    className={cx(
                      styles,
                      commonStyles,
                      `bio-guide-card${
                        testResult?.corresponde_a_pessoa
                          ? " bio-guide-card-ok"
                          : testResult
                            ? " bio-guide-card-warn"
                            : ""
                      }`,
                    )}
                  >
                    <span className={cx(styles, commonStyles, "bio-step-badge")}>Teste real (1:N)</span>
                    <p className={cx(styles, commonStyles, "bio-prompt-title")}>
                      Peça para {pessoa.nome_completo.split(" ")[0]} olhar para a câmera
                    </p>
                    <p className={cx(styles, commonStyles, "subtext")}>
                      O sistema fará 2 leituras seguidas e comparará no servidor contra todos os cadastros ativos (sem registrar embarque).
                    </p>
                  </div>

                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-primary button-full bio-capture-btn")}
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
                    autoSaveTriggeredRef.current = false;
                    setSamples([]);
                    setTestResult(null);
                    setLiveQuality(null);
                    setCaptureSessionKey((prev) => prev + 1);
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
