/**
 * Modal de gestão biométrica no Portal RH (`OnibusPessoasPage`).
 *
 * Orquestra as 3 etapas LGPD: aceite da versão do termo (ou recusa/exclusão física),
 * captura guiada em 3 poses estilo Gov.br (`FRONTAL`, `ESQUERDA`, `DIREITA`) via
 * MediaPipe + GhostFaceNet 512D no servidor, e teste imediato 1:N sem gravar embarque.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import styles from "../pages/OnibusPages.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { ApiError, messageFromApiError } from "../../../shared/api/apiError";
import { onibusApi } from "../api";
import {
  attachStreamAndWaitReady,
  captureTwoConsecutiveFrames,
  ensureFaceModelsLoaded,
  FACE_MODEL_VERSION,
  GUIDED_ENROLLMENT_POSES,
  runGuidedEnrollmentLoop,
  startFrontCamera,
  stopCameraStream,
} from "../faceEngine";
import type { FaceQualityStatus, GuidedEnrollmentSample } from "../faceEngine";
import type { OnibusBiometriaTesteResponse, OnibusPessoa } from "../types";
import { FaceOvalOverlay } from "./FaceOvalOverlay";
import type { OvalVisualTone } from "./FaceOvalOverlay";

type Props = {
  pessoa: OnibusPessoa;
  onClose: () => void;
  onUpdated: (updated: OnibusPessoa, message: string) => void;
};

type ModalStep = "LGPD" | "CAPTURE" | "TEST";

const TOTAL_POSES = GUIDED_ENROLLMENT_POSES.length;
const DEFAULT_LGPD_VERSION = "v1.0";

export function BiometriaModal({ pessoa, onClose, onUpdated }: Props) {
  const [step, setStep] = useState<ModalStep>("LGPD");
  const [lgpdVersion, setLgpdVersion] = useState(pessoa.termo_lgpd_versao ?? DEFAULT_LGPD_VERSION);
  const [lgpdAccepted, setLgpdAccepted] = useState(
    pessoa.biometria_situacao === "CADASTRADA" && Boolean(pessoa.termo_lgpd_versao),
  );

  const [cameraReady, setCameraReady] = useState(false);
  const [loadingModelsMsg, setLoadingModelsMsg] = useState("");
  const [error, setError] = useState("");
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  const [displayedStatus, setDisplayedStatus] = useState<FaceQualityStatus>("SEM_ROSTO");
  const [displayedMessage, setDisplayedMessage] = useState("Encaixe o rosto dentro do oval.");
  const [holdProgress, setHoldProgress] = useState(0);
  const [inCooldown, setInCooldown] = useState(false);
  const [flashKey, setFlashKey] = useState(0);
  const [samples, setSamples] = useState<GuidedEnrollmentSample[]>([]);
  const [captureSessionKey, setCaptureSessionKey] = useState(0);

  const [testing, setTesting] = useState(false);
  const [testProgress, setTestProgress] = useState("");
  const [testHoldProgress, setTestHoldProgress] = useState(0);
  const [testStatus, setTestStatus] = useState<FaceQualityStatus>("SEM_ROSTO");
  const [testResult, setTestResult] = useState<OnibusBiometriaTesteResponse | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRefuse, setConfirmRefuse] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const modalBodyRef = useRef<HTMLDivElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const testAbortRef = useRef<AbortController | null>(null);
  const samplesRef = useRef<GuidedEnrollmentSample[]>([]);
  const autoSaveTriggeredRef = useRef(false);
  const onUpdatedRef = useRef(onUpdated);

  samplesRef.current = samples;
  onUpdatedRef.current = onUpdated;

  const setBannerError = useCallback((message: string, status: number | null = null) => {
    setError(message);
    setErrorStatus(status);
    if (message) {
      modalBodyRef.current?.scrollTo({ top: 0, behavior: "smooth" });
    }
  }, []);

  const shutdownCamera = useCallback(() => {
    testAbortRef.current?.abort();
    testAbortRef.current = null;
    stopCameraStream(streamRef.current, videoRef.current);
    streamRef.current = null;
    setCameraReady(false);
  }, []);

  useEffect(() => {
    // Pré-carrega o MediaPipe local em segundo plano já na tela do termo LGPD.
    void ensureFaceModelsLoaded().catch(() => undefined);
    return () => shutdownCamera();
  }, [shutdownCamera]);

  // Liga câmera em paralelo com o detector local ao entrar em CAPTURE ou TEST
  useEffect(() => {
    if (step !== "CAPTURE" && step !== "TEST") {
      shutdownCamera();
      return;
    }

    let cancelled = false;
    setBannerError("");

    const startCameraTask = async () => {
      const video = videoRef.current;
      if (!video) return;
      if (streamRef.current) {
        const hasLive = streamRef.current.getVideoTracks().some((t) => t.readyState === "live");
        if (hasLive) {
          const needsAttach =
            video.srcObject !== streamRef.current || video.videoWidth === 0 || video.paused;
          if (needsAttach) {
            if (!cancelled) setCameraReady(false);
            try {
              await attachStreamAndWaitReady(video, streamRef.current);
              if (!cancelled) setCameraReady(true);
              return;
            } catch {
              // No iOS Safari, reaproveitar stream após troca de <video> pode falhar; reabre limpo
              stopCameraStream(streamRef.current, video);
              streamRef.current = null;
            }
          } else {
            if (!cancelled) setCameraReady(true);
            return;
          }
        } else {
          stopCameraStream(streamRef.current, video);
          streamRef.current = null;
        }
      }
      if (!cancelled) setCameraReady(false);
      const stream = await startFrontCamera(video);
      if (cancelled) {
        stopCameraStream(stream, video);
        return;
      }
      streamRef.current = stream;
      setCameraReady(true);
    };

    const loadModelsTask = async () => {
      setLoadingModelsMsg("Preparando detecção facial local...");
      await ensureFaceModelsLoaded((stage) => {
        if (!cancelled) setLoadingModelsMsg(stage);
      });
      if (!cancelled) setLoadingModelsMsg("");
    };

    void Promise.all([startCameraTask(), loadModelsTask()]).catch((err: unknown) => {
      if (!cancelled) {
        setLoadingModelsMsg("");
        setBannerError(
          err instanceof Error ? err.message : "Erro ao iniciar câmera ou modelos faciais.",
        );
      }
    });

    return () => {
      cancelled = true;
    };
  }, [step, shutdownCamera, setBannerError]);

  // Loop guiado estilo Gov.br: 3 poses com validação real de ângulo + trava de 500 ms + respiro
  useEffect(() => {
    if (step !== "CAPTURE" || !cameraReady || loadingModelsMsg || saving) return;
    if (samplesRef.current.length >= TOTAL_POSES) return;
    const video = videoRef.current;
    if (!video) return;

    const controller = new AbortController();
    void runGuidedEnrollmentLoop(video, {
      poses: GUIDED_ENROLLMENT_POSES,
      initialCount: samplesRef.current.length,
      holdMs: 500,
      cooldownMs: 850,
      hysteresisMs: 380,
      ovalCenterY: 0.49,
      signal: controller.signal,
      onFrameState: (state) => {
        if (controller.signal.aborted) return;
        setDisplayedStatus(state.displayedStatus);
        setDisplayedMessage(state.displayedMessage);
        setHoldProgress(state.holdProgress);
        setInCooldown(state.inCooldown);
      },
      onSampleCaptured: (sample) => {
        if (controller.signal.aborted) return;
        setBannerError("");
        setFlashKey((prev) => prev + 1);
        setSamples((prev) => (prev.length >= TOTAL_POSES ? prev : [...prev, sample]));
      },
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) {
        setBannerError(
          err instanceof Error ? err.message : "Não foi possível capturar a pose facial.",
        );
      }
    });

    return () => {
      controller.abort();
      setHoldProgress(0);
      setInCooldown(false);
    };
  }, [step, cameraReady, loadingModelsMsg, saving, captureSessionKey, setBannerError]);

  const handleStartCapture = () => {
    setBannerError("");
    if (lgpdVersion.trim().length < 2) {
      setBannerError("Informe a versão do termo LGPD (ex.: v1.0).");
      return;
    }
    if (!lgpdAccepted) {
      setBannerError("Confirme a ciência/assinatura do termo LGPD antes de capturar o rosto.");
      return;
    }
    autoSaveTriggeredRef.current = false;
    setSamples([]);
    setTestResult(null);
    setDisplayedStatus("SEM_ROSTO");
    setDisplayedMessage("Encaixe o rosto dentro do oval.");
    setHoldProgress(0);
    setInCooldown(false);
    setCaptureSessionKey((prev) => prev + 1);
    setStep("CAPTURE");
  };

  const handleRestartCapture = () => {
    autoSaveTriggeredRef.current = false;
    setSamples([]);
    setDisplayedStatus("SEM_ROSTO");
    setDisplayedMessage("Encaixe o rosto dentro do oval.");
    setHoldProgress(0);
    setInCooldown(false);
    setBannerError("");
    setCaptureSessionKey((prev) => prev + 1);
  };

  const handleSaveBiometry = useCallback(
    async (samplesOverride?: GuidedEnrollmentSample[]) => {
      const list = samplesOverride ?? samplesRef.current;
      if (list.length < TOTAL_POSES) {
        setBannerError(`Aguarde concluir as ${TOTAL_POSES} poses guiadas antes de salvar.`);
        return;
      }
      setSaving(true);
      setBannerError("");
      try {
        const updated = await onibusApi.upsertBiometria(pessoa.id_pessoa, {
          imagens_base64: list.map((s) => s.imageBase64),
          qualidade: list.map((s) => s.score),
          versao_modelo: FACE_MODEL_VERSION,
          termo_lgpd_versao: lgpdVersion.trim(),
        });
        onUpdatedRef.current(
          updated,
          `Biometria de "${updated.nome_completo}" salva (${list.length} poses · GhostFaceNet 512D).`,
        );
        setTestResult(null);
        setStep("TEST");
      } catch (err: unknown) {
        const status = err instanceof ApiError ? err.status : null;
        const baseMsg = messageFromApiError(err);
        const displayMsg =
          status && !baseMsg.includes(`HTTP ${status}`) ? `${baseMsg} (HTTP ${status})` : baseMsg;
        setBannerError(displayMsg, status);
      } finally {
        setSaving(false);
      }
    },
    [lgpdVersion, pessoa.id_pessoa, setBannerError],
  );

  // Salva automaticamente ao completar as 3 poses guiadas sem exigir clique adicional
  useEffect(() => {
    if (step !== "CAPTURE" || samples.length < TOTAL_POSES || saving || autoSaveTriggeredRef.current) {
      return;
    }
    autoSaveTriggeredRef.current = true;
    void handleSaveBiometry(samples);
  }, [step, samples, saving, handleSaveBiometry]);

  const handleRunTest = async () => {
    if (!videoRef.current || !cameraReady) return;
    setTesting(true);
    setBannerError("");
    setTestResult(null);
    setTestProgress("Olhe de frente para a câmera...");
    setTestHoldProgress(0);
    setTestStatus("SEM_ROSTO");
    const controller = new AbortController();
    testAbortRef.current = controller;
    try {
      const captured = await captureTwoConsecutiveFrames(videoRef.current, {
        timeoutMs: 8000,
        ovalCenterY: 0.49,
        signal: controller.signal,
        onProgress: ({ message, status, holdProgress: progress, secondsLeft }) => {
          setTestProgress(`${message} (${secondsLeft}s)`);
          setTestHoldProgress(progress);
          setTestStatus(status);
        },
      });
      setFlashKey((prev) => prev + 1);
      setTestProgress("Comparando com os cadastros no servidor...");
      const result = await onibusApi.testBiometria(pessoa.id_pessoa, {
        imagens_base64: captured.imagensBase64,
        versao_modelo: FACE_MODEL_VERSION,
      });
      setTestResult(result);
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        const status = err instanceof ApiError ? err.status : null;
        setBannerError(messageFromApiError(err), status);
      }
    } finally {
      setTesting(false);
      setTestProgress("");
      setTestHoldProgress(0);
      testAbortRef.current = null;
    }
  };

  const handleRefuse = async () => {
    setBannerError("");
    if (lgpdVersion.trim().length < 2) {
      setBannerError("Informe a versão do termo LGPD para registrar a recusa.");
      return;
    }
    setSaving(true);
    try {
      const updated = await onibusApi.refuseBiometria(pessoa.id_pessoa, {
        termo_lgpd_versao: lgpdVersion.trim(),
      });
      onUpdatedRef.current(
        updated,
        `Recusa de biometria registrada para "${updated.nome_completo}". O embarque será registrado manualmente pela supervisão.`,
      );
      shutdownCamera();
      onClose();
    } catch (err: unknown) {
      setBannerError(messageFromApiError(err), err instanceof ApiError ? err.status : null);
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteBiometry = async () => {
    setSaving(true);
    setBannerError("");
    try {
      const updated = await onibusApi.deleteBiometria(pessoa.id_pessoa);
      onUpdatedRef.current(
        updated,
        `Vetores biométricos de "${updated.nome_completo}" excluídos fisicamente.`,
      );
      setConfirmDelete(false);
      shutdownCamera();
      onClose();
    } catch (err: unknown) {
      setBannerError(messageFromApiError(err), err instanceof ApiError ? err.status : null);
    } finally {
      setSaving(false);
    }
  };

  const activePose = GUIDED_ENROLLMENT_POSES[samples.length] ?? null;
  const isCaptureDone = samples.length >= TOTAL_POSES;
  const isSaveFailed = isCaptureDone && !saving && Boolean(error);
  const isFaceValidationRejection = isSaveFailed && errorStatus === 422;
  const isFaceOk = !isCaptureDone && !loadingModelsMsg && (displayedStatus === "OK" || inCooldown);
  const isFaceWarn =
    !isCaptureDone &&
    !loadingModelsMsg &&
    !inCooldown &&
    displayedStatus !== "OK" &&
    displayedStatus !== "SEM_ROSTO";

  const captureOvalTone: OvalVisualTone = error
    ? "error"
    : isCaptureDone || isFaceOk
      ? "ok"
      : isFaceWarn
        ? "warn"
        : "neutral";

  const captureStatusMessage = isSaveFailed
    ? error
    : loadingModelsMsg
      ? loadingModelsMsg
      : saving
        ? "Extraindo vetores 512D e salvando..."
        : isCaptureDone
          ? `${TOTAL_POSES} poses concluídas! Salvando automaticamente...`
          : !cameraReady
            ? "Iniciando câmera..."
            : displayedMessage;

  const testOvalTone: OvalVisualTone = testResult
    ? testResult.corresponde_a_pessoa
      ? "ok"
      : "warn"
    : testing
      ? testStatus === "OK"
        ? "ok"
        : testStatus === "SEM_ROSTO"
          ? "neutral"
          : "warn"
      : "neutral";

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

        <div ref={modalBodyRef} className={cx(styles, commonStyles, "modal-body")}>
          {error && (
            <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">
              {error}
            </div>
          )}

          {step === "LGPD" && (
            <>
              <div className={cx(styles, commonStyles, "info-box")}>
                <strong>Situação atual:</strong>{" "}
                {pessoa.biometria_situacao === "CADASTRADA"
                  ? `Biometria cadastrada (${pessoa.quantidade_templates} vetores · Termo ${pessoa.termo_lgpd_versao ?? "—"}). Um novo cadastro substitui os vetores anteriores.`
                  : pessoa.biometria_situacao === "RECUSADA"
                    ? `Biometria recusada (Termo ${pessoa.termo_lgpd_versao ?? "—"}). A pessoa embarca normalmente com registro manual da supervisão.`
                    : "Biometria pendente. Nenhuma foto do cadastro é salva — o servidor extrai apenas os vetores matemáticos criptografados em memória."}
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

              {confirmRefuse && (
                <div className={cx(styles, commonStyles, "warning-box")}>
                  <strong>Confirmar recusa de biometria?</strong>
                  Os {pessoa.quantidade_templates} vetores salvos de "{pessoa.nome_completo}" serão apagados definitivamente e o embarque passará a exigir registro manual pela supervisão.
                  <div style={{ display: "flex", gap: "8px", marginTop: "10px" }}>
                    <button
                      type="button"
                      className={cx(styles, commonStyles, "button button-danger")}
                      disabled={saving}
                      onClick={() => void handleRefuse()}
                    >
                      {saving ? "Registrando..." : "Confirmar recusa"}
                    </button>
                    <button
                      type="button"
                      className={cx(styles, commonStyles, "button button-secondary")}
                      onClick={() => setConfirmRefuse(false)}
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
                    onClick={() => {
                      setConfirmRefuse(false);
                      setConfirmDelete(true);
                    }}
                  >
                    Excluir biometria
                  </button>
                )}
                {!confirmRefuse && (
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-secondary")}
                    disabled={saving}
                    onClick={() => {
                      if (pessoa.quantidade_templates > 0) {
                        setConfirmDelete(false);
                        setConfirmRefuse(true);
                      } else {
                        void handleRefuse();
                      }
                    }}
                  >
                    Registrar recusa
                  </button>
                )}
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-primary")}
                  disabled={saving}
                  onClick={handleStartCapture}
                >
                  Iniciar captura guiada (3 poses)
                </button>
              </div>
            </>
          )}

          {step === "CAPTURE" && (
            <>
              <div className={cx(styles, commonStyles, "bio-capture-grid")}>
                <div className={cx(styles, commonStyles, "bio-camera-box")}>
                  <video ref={videoRef} className={cx(styles, commonStyles, "bio-video")} autoPlay muted playsInline />
                  <FaceOvalOverlay
                    tone={captureOvalTone}
                    progress={isCaptureDone ? 1 : holdProgress}
                    direction={inCooldown || isCaptureDone ? "FRONT" : (activePose?.direction ?? "FRONT")}
                    flashKey={flashKey}
                  />
                  {cameraReady && (
                    <>
                      <div className={cx(styles, commonStyles, "bio-hud-top")}>
                        <span className={cx(styles, commonStyles, "bio-hud-pill")}>
                          {isCaptureDone
                            ? saving
                              ? `${TOTAL_POSES}/${TOTAL_POSES} · Processando 512D...`
                              : `${TOTAL_POSES}/${TOTAL_POSES} poses concluídas`
                            : `Pose ${samples.length + 1}/${TOTAL_POSES} · ${activePose?.shortLabel ?? ""}`}
                        </span>
                      </div>
                      <div className={cx(styles, commonStyles, "bio-hud-bottom")}>
                        <span
                          className={cx(
                            styles,
                            commonStyles,
                            `bio-hud-pill bio-hud-status${
                              isSaveFailed
                                ? " bio-hud-status-error"
                                : isFaceOk || isCaptureDone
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
                        isSaveFailed
                          ? " bio-guide-card-error"
                          : isFaceOk || isCaptureDone
                            ? " bio-guide-card-ok"
                            : isFaceWarn
                              ? " bio-guide-card-warn"
                              : ""
                      }`,
                    )}
                  >
                    <span className={cx(styles, commonStyles, "bio-step-badge")}>
                      {isFaceValidationRejection
                        ? "Ajuste a captura"
                        : isSaveFailed
                          ? "Falha ao salvar"
                          : isCaptureDone
                            ? "Pronto para salvar"
                            : `Pose ${samples.length + 1} de ${TOTAL_POSES}`}
                    </span>
                    <p className={cx(styles, commonStyles, "bio-prompt-title")}>
                      {isFaceValidationRejection
                        ? "Refaça as 3 poses"
                        : isSaveFailed
                          ? "Não foi possível salvar agora"
                          : isCaptureDone
                            ? "3 poses capturadas!"
                            : activePose?.shortLabel ?? "Olhe de frente"}
                    </p>
                    <p
                      className={cx(
                        styles,
                        commonStyles,
                        `bio-quality-msg${
                          isSaveFailed
                            ? " bio-quality-error"
                            : isFaceOk || isCaptureDone
                              ? " bio-quality-ok"
                              : isFaceWarn
                                ? ""
                                : " bio-quality-neutral"
                        }`,
                      )}
                    >
                      {captureStatusMessage}
                    </p>
                    <div
                      className={cx(styles, commonStyles, "bio-progress-dots")}
                      aria-label={`${samples.length} de ${TOTAL_POSES} poses`}
                    >
                      {GUIDED_ENROLLMENT_POSES.map((poseSpec, idx) => (
                        <span
                          key={poseSpec.id}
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
                      <strong>Poses guiadas ({samples.length}/{TOTAL_POSES})</strong>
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
                    <ul className={cx(styles, commonStyles, "bio-samples-list")}>
                      {GUIDED_ENROLLMENT_POSES.map((poseSpec, idx) => {
                        const done = idx < samples.length;
                        const active = idx === samples.length;
                        return (
                          <li key={poseSpec.id}>
                            <span>{poseSpec.label}</span>
                            <span
                              className={cx(
                                styles,
                                commonStyles,
                                done
                                  ? "tag tag-active"
                                  : active
                                    ? "tag tag-warning"
                                    : "tag tag-inactive",
                              )}
                            >
                              {done ? "Capturada" : active ? "Agora" : "Aguardando"}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                </div>
              </div>

              <div className={cx(styles, commonStyles, "modal-actions")}>
                <button
                  type="button"
                  className={cx(styles, commonStyles, "button button-secondary")}
                  disabled={saving}
                  onClick={() => setStep("LGPD")}
                >
                  Voltar
                </button>
                {isFaceValidationRejection ? (
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-primary")}
                    disabled={saving}
                    onClick={handleRestartCapture}
                  >
                    Refazer captura (3 poses)
                  </button>
                ) : (
                  <button
                    type="button"
                    className={cx(styles, commonStyles, "button button-primary")}
                    disabled={saving || samples.length < TOTAL_POSES}
                    onClick={() => {
                      autoSaveTriggeredRef.current = true;
                      void handleSaveBiometry();
                    }}
                  >
                    {saving
                      ? "Processando e salvando..."
                      : isSaveFailed
                        ? "Tentar enviar novamente"
                        : "Salvar biometria e testar"}
                  </button>
                )}
              </div>
            </>
          )}

          {step === "TEST" && (
            <>
              <div className={cx(styles, commonStyles, "bio-capture-grid")}>
                <div className={cx(styles, commonStyles, "bio-camera-box")}>
                  <video ref={videoRef} className={cx(styles, commonStyles, "bio-video")} autoPlay muted playsInline />
                  <FaceOvalOverlay
                    tone={testOvalTone}
                    progress={testing ? testHoldProgress : testResult?.corresponde_a_pessoa ? 1 : 0}
                    flashKey={flashKey}
                    size="large"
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
                              testResult?.corresponde_a_pessoa || (testing && testStatus === "OK")
                                ? " bio-hud-status-ok"
                                : testResult || (testing && testStatus !== "SEM_ROSTO")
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
                      O sistema capturará 2 frames nítidos e comparará via GhostFaceNet 512D contra todos os cadastros ativos (sem gravar embarque).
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
                    setDisplayedStatus("SEM_ROSTO");
                    setDisplayedMessage("Encaixe o rosto dentro do oval.");
                    setHoldProgress(0);
                    setInCooldown(false);
                    setCaptureSessionKey((prev) => prev + 1);
                    setStep("CAPTURE");
                  }}
                >
                  Recadastrar poses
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
