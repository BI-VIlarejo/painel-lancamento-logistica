/**
 * Página dedicada e simplificada para gestores cadastrarem seus colaboradores + biometria.
 *
 * Acessada via link mágico (`/onibus/cadastro?t=<token>`) sem login no Portal nem menus
 * administrativos. Reutiliza o detector MediaPipe + loop guiado de 3 poses de `faceEngine.ts`
 * e salva de forma atômica via `X-Convite-Token`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import styles from "./OnibusGestorCadastroPage.module.css";
import commonStyles from "../../../shared/styles/common.module.css";
import { cx } from "../../../shared/styles/classNames";
import { BrandMark } from "../../../shared/components/BrandMark";
import { isDemoMode } from "../../../shared/api/apiClient";
import { ApiError, messageFromApiError } from "../../../shared/api/apiError";
import {
  attachStreamAndWaitReady,
  CameraTrackEndedError,
  ensureFaceModelsLoaded,
  FACE_MODEL_VERSION,
  GUIDED_ENROLLMENT_POSES,
  runGuidedEnrollmentLoop,
  startFrontCamera,
  stopCameraStream,
} from "../faceEngine";
import type { FaceQualityStatus, GuidedEnrollmentSample } from "../faceEngine";
import { FaceOvalOverlay } from "../components/FaceOvalOverlay";
import type { OvalVisualTone } from "../components/FaceOvalOverlay";
import { ConviteInvalidoError, gestorCadastroApi } from "../gestorCadastroApi";
import type {
  OnibusCadastroGestorContext,
  OnibusCadastroGestorPessoaResponse,
} from "../types";

type FlowStep = "FORM" | "CAMERA" | "SUCCESS";

const TOTAL_POSES = GUIDED_ENROLLMENT_POSES.length;
const POSE_SHORT_CHIP: Record<string, string> = {
  FRONTAL: "1. Frente",
  ESQUERDA: "2. Esquerda",
  DIREITA: "3. Direita",
};

function readInviteTokenFromUrl(): string {
  // Aceita fragmento (#t=...) e query string (?t=...) para compatibilidade com links já enviados
  const hashRaw = window.location.hash.replace(/^#/, "");
  if (hashRaw) {
    const hashParams = new URLSearchParams(hashRaw);
    const fromHash = (hashParams.get("t") ?? hashParams.get("token") ?? "").trim();
    if (fromHash) return fromHash;
  }
  const params = new URLSearchParams(window.location.search);
  return (params.get("t") ?? params.get("token") ?? "").trim();
}

export function OnibusGestorCadastroPage() {
  const inviteToken = useMemo(() => readInviteTokenFromUrl(), []);

  const [loadingContext, setLoadingContext] = useState(true);
  const [context, setContext] = useState<OnibusCadastroGestorContext | null>(null);
  const [linkBlockedMsg, setLinkBlockedMsg] = useState("");
  const [linkCanRetry, setLinkCanRetry] = useState(false);

  const [step, setStep] = useState<FlowStep>("FORM");
  const [nomeCompleto, setNomeCompleto] = useState("");
  const [setorLivre, setSetorLivre] = useState("");
  const [lgpdAccepted, setLgpdAccepted] = useState(false);
  const [formError, setFormError] = useState("");

  const [cameraReady, setCameraReady] = useState(false);
  const [modelsReady, setModelsReady] = useState(false);
  const [loadingModelsMsg, setLoadingModelsMsg] = useState("");
  const [captureError, setCaptureError] = useState("");
  const [captureErrorStatus, setCaptureErrorStatus] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  const [displayedStatus, setDisplayedStatus] = useState<FaceQualityStatus>("SEM_ROSTO");
  const [displayedMessage, setDisplayedMessage] = useState("Encaixe o rosto dentro do oval.");
  const [holdProgress, setHoldProgress] = useState(0);
  const [inCooldown, setInCooldown] = useState(false);
  const [flashKey, setFlashKey] = useState(0);
  const [samples, setSamples] = useState<GuidedEnrollmentSample[]>([]);
  const [captureSessionKey, setCaptureSessionKey] = useState(0);
  const [cameraRecoveryKey, setCameraRecoveryKey] = useState(0);

  const [savedPerson, setSavedPerson] = useState<OnibusCadastroGestorPessoaResponse | null>(null);
  const [sessionCount, setSessionCount] = useState(0);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const samplesRef = useRef<GuidedEnrollmentSample[]>([]);
  const autoSaveTriggeredRef = useRef(false);

  samplesRef.current = samples;

  const shutdownCamera = useCallback(() => {
    stopCameraStream(streamRef.current, videoRef.current);
    streamRef.current = null;
    setCameraReady(false);
  }, []);

  const loadInviteContext = useCallback(async () => {
    if (!inviteToken && !isDemoMode) {
      setLoadingContext(false);
      setLinkBlockedMsg("Link incompleto. Abra novamente o endereço completo enviado pelo RH.");
      setLinkCanRetry(false);
      return;
    }

    setLoadingContext(true);
    setLinkBlockedMsg("");
    setLinkCanRetry(false);
    try {
      const ctx = await gestorCadastroApi.getContexto(inviteToken || "demo-token");
      setContext(ctx);
      // Pré-aquece os modelos locais em segundo plano enquanto o gestor preenche o nome.
      void ensureFaceModelsLoaded().catch(() => undefined);
    } catch (err: unknown) {
      setContext(null);
      if (err instanceof ConviteInvalidoError) {
        setLinkBlockedMsg(err.message);
        setLinkCanRetry(false);
      } else {
        setLinkBlockedMsg(messageFromApiError(err));
        setLinkCanRetry(true);
      }
    } finally {
      setLoadingContext(false);
    }
  }, [inviteToken]);

  useEffect(() => {
    void loadInviteContext();
    return () => shutdownCamera();
  }, [loadInviteContext, shutdownCamera]);

  // Liga a câmera frontal e garante detector local ativo ao entrar no passo CAMERA.
  useEffect(() => {
    if (step !== "CAMERA") {
      shutdownCamera();
      return;
    }

    let cancelled = false;
    setCaptureError("");
    setCaptureErrorStatus(null);

    const startCameraTask = async () => {
      const video = videoRef.current;
      if (!video) return;
      if (streamRef.current) {
        const hasLive = streamRef.current.getVideoTracks().some((track) => track.readyState === "live");
        if (hasLive) {
          if (video.srcObject !== streamRef.current || video.videoWidth === 0 || video.paused) {
            setCameraReady(false);
            try {
              await attachStreamAndWaitReady(video, streamRef.current);
              if (!cancelled) setCameraReady(true);
              return;
            } catch {
              stopCameraStream(streamRef.current, video);
              streamRef.current = null;
            }
          } else {
            setCameraReady(true);
            return;
          }
        } else {
          stopCameraStream(streamRef.current, video);
          streamRef.current = null;
        }
      }
      setCameraReady(false);
      const stream = await startFrontCamera(video);
      if (cancelled) {
        stopCameraStream(stream, video);
        return;
      }
      streamRef.current = stream;
      setCameraReady(true);
    };

    const loadModelsTask = async () => {
      setModelsReady(false);
      setLoadingModelsMsg("Preparando câmera facial...");
      await ensureFaceModelsLoaded((stage) => {
        if (!cancelled) setLoadingModelsMsg(stage);
      });
      if (!cancelled) {
        setModelsReady(true);
        setLoadingModelsMsg("");
      }
    };

    void Promise.all([startCameraTask(), loadModelsTask()]).catch((err: unknown) => {
      if (!cancelled) {
        setLoadingModelsMsg("");
        setCaptureError(
          err instanceof Error
            ? err.message
            : "Não foi possível abrir a câmera frontal. Verifique a permissão no navegador.",
        );
      }
    });

    return () => {
      cancelled = true;
    };
  }, [step, shutdownCamera, cameraRecoveryKey]);

  // No celular (iOS/Android), minimizações podem pausar ou encerrar a trilha da câmera.
  useEffect(() => {
    if (step !== "CAMERA") return;
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      const video = videoRef.current;
      const hasLive = Boolean(
        streamRef.current?.getVideoTracks().some((track) => track.readyState === "live"),
      );
      if (!hasLive || !video || video.paused || video.videoWidth === 0) {
        setCameraRecoveryKey((prev) => prev + 1);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, [step]);

  // Loop guiado estilo Gov.br: 3 poses com trava de estabilidade e intervalo entre capturas.
  useEffect(() => {
    if (step !== "CAMERA" || !cameraReady || !modelsReady || loadingModelsMsg || saving) return;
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
      ovalCenterY: 0.445,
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
        setCaptureError("");
        setCaptureErrorStatus(null);
        setFlashKey((prev) => prev + 1);
        setSamples((prev) => (prev.length >= TOTAL_POSES ? prev : [...prev, sample]));
      },
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return;
      if (err instanceof CameraTrackEndedError) {
        shutdownCamera();
        setCameraRecoveryKey((prev) => prev + 1);
        return;
      }
      setCaptureError(
        err instanceof Error ? err.message : "Erro ao analisar o rosto. Tente refazer as poses.",
      );
    });

    return () => {
      controller.abort();
      setHoldProgress(0);
      setInCooldown(false);
    };
  }, [step, cameraReady, modelsReady, loadingModelsMsg, saving, captureSessionKey, shutdownCamera]);

  const submitPersonWithSamples = useCallback(
    async (samplesOverride?: GuidedEnrollmentSample[]) => {
      if (!context) return;
      const list = samplesOverride ?? samplesRef.current;
      if (list.length < TOTAL_POSES) return;

      setSaving(true);
      setCaptureError("");
      setCaptureErrorStatus(null);
      try {
        const created = await gestorCadastroApi.registerPessoa(inviteToken || "demo-token", {
          nome_completo: nomeCompleto.trim(),
          setor_trabalho: context.setor_travado
            ? context.setor_trabalho
            : setorLivre.trim() || null,
          id_rota_habitual: context.id_rota_padrao ?? null,
          imagens_base64: list.map((item) => item.imageBase64),
          qualidade: list.map((item) => item.score),
          versao_modelo: context.versao_modelo_facial || FACE_MODEL_VERSION,
          termo_lgpd_versao: context.termo_lgpd_versao_padrao || "v1.0",
        });
        shutdownCamera();
        setSavedPerson(created);
        setSessionCount((prev) => prev + 1);
        setStep("SUCCESS");
      } catch (err: unknown) {
        if (err instanceof ConviteInvalidoError) {
          shutdownCamera();
          setContext(null);
          setLinkBlockedMsg(err.message);
          setLinkCanRetry(false);
          return;
        }
        const status = err instanceof ApiError ? err.status : null;
        setCaptureError(messageFromApiError(err));
        setCaptureErrorStatus(status);
      } finally {
        setSaving(false);
      }
    },
    [context, inviteToken, nomeCompleto, setorLivre, shutdownCamera],
  );

  // Salva automaticamente ao concluir a 3ª pose sem exigir clique extra.
  useEffect(() => {
    if (step !== "CAMERA" || samples.length < TOTAL_POSES || saving || autoSaveTriggeredRef.current) {
      return;
    }
    autoSaveTriggeredRef.current = true;
    void submitPersonWithSamples(samples);
  }, [step, samples, saving, submitPersonWithSamples]);

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    setFormError("");
    const cleanedName = nomeCompleto.trim();
    if (cleanedName.length < 2) {
      setFormError("Informe o nome completo do colaborador (mínimo 2 caracteres).");
      return;
    }
    if (!lgpdAccepted) {
      setFormError("Confirme o aceite do colaborador para o uso da biometria facial (LGPD).");
      return;
    }
    autoSaveTriggeredRef.current = false;
    setSamples([]);
    setCaptureError("");
    setCaptureErrorStatus(null);
    setDisplayedStatus("SEM_ROSTO");
    setDisplayedMessage("Encaixe o rosto dentro do oval.");
    setHoldProgress(0);
    setInCooldown(false);
    setCaptureSessionKey((prev) => prev + 1);
    setStep("CAMERA");
  };

  const handleRestartPhotos = () => {
    autoSaveTriggeredRef.current = false;
    setSamples([]);
    setCaptureError("");
    setCaptureErrorStatus(null);
    setDisplayedStatus("SEM_ROSTO");
    setDisplayedMessage("Encaixe o rosto dentro do oval.");
    setHoldProgress(0);
    setInCooldown(false);
    const hasLiveTrack = Boolean(
      streamRef.current?.getVideoTracks().some((track) => track.readyState === "live"),
    );
    if (!cameraReady || !modelsReady || !hasLiveTrack) {
      setCameraRecoveryKey((prev) => prev + 1);
    }
    setCaptureSessionKey((prev) => prev + 1);
  };

  const handleStartNextPerson = () => {
    shutdownCamera();
    autoSaveTriggeredRef.current = false;
    setNomeCompleto("");
    if (!context?.setor_travado) {
      setSetorLivre("");
    }
    setLgpdAccepted(false);
    setFormError("");
    setSamples([]);
    setCaptureError("");
    setCaptureErrorStatus(null);
    setSavedPerson(null);
    setStep("FORM");
  };

  const activePose = GUIDED_ENROLLMENT_POSES[samples.length] ?? null;
  const isCaptureDone = samples.length >= TOTAL_POSES;
  const isSaveFailed = isCaptureDone && !saving && Boolean(captureError);
  const isFaceValidationRejection = isSaveFailed && captureErrorStatus === 422;
  const isConflictError = isSaveFailed && captureErrorStatus === 409;
  const isFaceOk = !isCaptureDone && !loadingModelsMsg && (displayedStatus === "OK" || inCooldown);
  const isFaceWarn =
    !isCaptureDone &&
    !loadingModelsMsg &&
    !inCooldown &&
    displayedStatus !== "OK" &&
    displayedStatus !== "SEM_ROSTO";

  const ovalTone: OvalVisualTone = captureError
    ? "error"
    : isCaptureDone || isFaceOk
      ? "ok"
      : isFaceWarn
        ? "warn"
        : "neutral";

  const cameraInstruction = isSaveFailed
    ? "Verifique o aviso acima"
    : loadingModelsMsg
      ? loadingModelsMsg
      : saving
        ? "Salvando cadastro facial..."
        : isCaptureDone
          ? "3 poses concluídas! Enviando..."
          : !cameraReady
            ? "Abrindo câmera..."
            : displayedMessage;

  return (
    <div className={styles.shell}>
      <div className={styles.container}>
        <header className={styles.topbar}>
          <div style={{ transform: "scale(0.82)", transformOrigin: "left center" }}>
            <BrandMark light />
          </div>
          <div className={styles["topbar-meta"]}>
            <p className={styles["topbar-kicker"]}>CONTROLE DO ÔNIBUS</p>
            {sessionCount > 0 && (
              <span className={styles["session-pill"]}>
                {sessionCount} {sessionCount === 1 ? "cadastrado" : "cadastrados"} hoje
              </span>
            )}
          </div>
        </header>

        {isDemoMode && (
          <div className={cx(styles, commonStyles, "notice notice-info")}>
            Modo demonstração ativo: os envios abaixo simulam o cadastro sem gravar no banco.
          </div>
        )}

        {loadingContext && (
          <section className={styles.card}>
            <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
              <span className={cx(styles, commonStyles, "spinner")} />
              <p className={styles.lead}>Validando link de cadastro...</p>
            </div>
          </section>
        )}

        {!loadingContext && linkBlockedMsg && (
          <section className={`${styles.card} ${styles["card-error"]}`} role="alert">
            <div className={styles["step-header"]}>
              <span className={styles["step-badge"]}>Acesso ao link</span>
              <h1>Link indisponível</h1>
              <p className={styles.lead}>{linkBlockedMsg}</p>
            </div>
            {linkCanRetry && (
              <button
                type="button"
                className={styles["btn-primary"]}
                onClick={() => void loadInviteContext()}
              >
                Tentar novamente
              </button>
            )}
          </section>
        )}

        {!loadingContext && !linkBlockedMsg && context && step === "FORM" && (
          <form className={styles.card} onSubmit={handleFormSubmit} noValidate>
            <div className={styles["step-header"]}>
              <span className={styles["step-badge"]}>Passo 1 de 2 · Dados</span>
              <h1>Cadastrar funcionário</h1>
              <p className={styles.lead}>
                Preencha o nome do colaborador e siga para as 3 fotos rápidas do rosto.
              </p>
            </div>

            <div className={styles["context-strip"]}>
              <span className={styles["context-chip"]}>Gestor: {context.nome_gestor}</span>
              {context.setor_trabalho && (
                <span className={styles["context-chip"]}>Setor: {context.setor_trabalho}</span>
              )}
            </div>

            {formError && (
              <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">
                {formError}
              </div>
            )}

            <label className={styles.field}>
              Nome completo do funcionário *
              <input
                type="text"
                required
                minLength={2}
                maxLength={160}
                autoComplete="name"
                value={nomeCompleto}
                onChange={(event) => setNomeCompleto(event.target.value)}
                placeholder="Ex.: Maria Aparecida Silva"
              />
            </label>

            {context.setor_travado ? (
              <div className={styles.field}>
                <span>Setor / Loja</span>
                <div className={styles["locked-sector"]}>
                  <span>{context.setor_trabalho}</span>
                  <span className={styles["locked-tag"]}>Definido no link</span>
                </div>
              </div>
            ) : (
              <label className={styles.field}>
                Setor / Loja (opcional)
                <input
                  type="text"
                  maxLength={100}
                  value={setorLivre}
                  onChange={(event) => setSetorLivre(event.target.value)}
                  placeholder="Ex.: Loja Macaé, Expedição"
                />
              </label>
            )}

            <label
              className={`${styles["lgpd-box"]} ${lgpdAccepted ? styles["lgpd-box-checked"] : ""}`}
            >
              <input
                type="checkbox"
                checked={lgpdAccepted}
                onChange={(event) => setLgpdAccepted(event.target.checked)}
              />
              <span>
                Confirmo que o(a) colaborador(a) concordou com o uso da{" "}
                <strong>biometria facial ({context.termo_lgpd_versao_padrao})</strong> apenas para
                embarque no ônibus. Nenhuma foto fica salva no sistema.
              </span>
            </label>

            <button type="submit" className={styles["btn-primary"]}>
              Avançar para foto do rosto (3 poses)
            </button>
          </form>
        )}

        {!loadingContext && !linkBlockedMsg && context && step === "CAMERA" && (
          <section className={styles.card}>
            <div className={styles["step-header"]}>
              <span className={styles["step-badge"]}>Passo 2 de 2 · Biometria Facial</span>
              <h1>{nomeCompleto.trim()}</h1>
              <p className={styles.lead}>
                {isSaveFailed
                  ? "Verifique o aviso abaixo antes de concluir."
                  : saving
                    ? "Processando e validando biometria..."
                    : "Posicione o rosto do colaborador no oval. As 3 fotos são tiradas sozinhas."}
              </p>
            </div>

            {captureError && (
              <div className={cx(styles, commonStyles, "notice notice-error")} role="alert">
                {captureError}
              </div>
            )}

            <div className={styles["camera-box"]}>
              <video
                ref={videoRef}
                className={styles["camera-video"]}
                autoPlay
                muted
                playsInline
              />
              <FaceOvalOverlay
                compact
                tone={ovalTone}
                progress={isSaveFailed ? 0 : isCaptureDone ? 1 : holdProgress}
                direction={inCooldown || isCaptureDone ? "FRONT" : (activePose?.direction ?? "FRONT")}
                flashKey={flashKey}
              />

              {cameraReady && !loadingModelsMsg && (
                <>
                  <div className={styles["hud-top"]}>
                    <span className={styles["hud-pill"]}>
                      {isCaptureDone
                        ? saving
                          ? `${TOTAL_POSES}/${TOTAL_POSES} · Salvando...`
                          : `${TOTAL_POSES}/${TOTAL_POSES} poses concluídas`
                        : `Pose ${samples.length + 1}/${TOTAL_POSES} · ${activePose?.shortLabel ?? ""}`}
                    </span>
                  </div>
                  <div className={styles["hud-bottom"]}>
                    <span
                      className={`${styles["hud-pill"]} ${
                        isSaveFailed
                          ? styles["hud-pill-error"]
                          : isFaceOk || isCaptureDone
                            ? styles["hud-pill-ok"]
                            : isFaceWarn
                              ? styles["hud-pill-warn"]
                              : ""
                      }`}
                    >
                      {cameraInstruction}
                    </span>
                  </div>
                </>
              )}

              {!captureError && (!cameraReady || !modelsReady || Boolean(loadingModelsMsg) || saving) && (
                <div className={styles["camera-loading"]}>
                  <span className={cx(styles, commonStyles, "spinner")} />
                  <span>
                    {saving
                      ? "Salvando cadastro e biometria..."
                      : loadingModelsMsg || "Iniciando câmera..."}
                  </span>
                </div>
              )}
            </div>

            <div className={styles["poses-strip"]} aria-label={`Poses ${samples.length} de ${TOTAL_POSES}`}>
              {GUIDED_ENROLLMENT_POSES.map((poseSpec, idx) => {
                const done = idx < samples.length;
                const active = idx === samples.length && !isSaveFailed;
                return (
                  <div
                    key={poseSpec.id}
                    className={`${styles["pose-chip"]} ${
                      done
                        ? styles["pose-chip-done"]
                        : active
                          ? styles["pose-chip-active"]
                          : ""
                    }`}
                  >
                    <span>{POSE_SHORT_CHIP[poseSpec.id] ?? poseSpec.shortLabel}</span>
                    <small>{done ? "Concluída" : active ? "Agora" : "Aguardando"}</small>
                  </div>
                );
              })}
            </div>

            <div className={styles["actions-stack"]}>
              {isConflictError && (
                <button
                  type="button"
                  className={styles["btn-primary"]}
                  disabled={saving}
                  onClick={handleStartNextPerson}
                >
                  Cadastrar outro funcionário
                </button>
              )}

              {isSaveFailed && !isFaceValidationRejection && !isConflictError && (
                <button
                  type="button"
                  className={styles["btn-primary"]}
                  disabled={saving}
                  onClick={() => void submitPersonWithSamples(samples)}
                >
                  Tentar enviar novamente
                </button>
              )}

              {!cameraReady && Boolean(captureError) && (
                <button
                  type="button"
                  className={styles["btn-primary"]}
                  disabled={saving}
                  onClick={handleRestartPhotos}
                >
                  Tentar abrir câmera novamente
                </button>
              )}

              {(samples.length > 0 || (Boolean(captureError) && cameraReady)) && (
                <button
                  type="button"
                  className={isFaceValidationRejection ? styles["btn-primary"] : styles["btn-secondary"]}
                  disabled={saving}
                  onClick={handleRestartPhotos}
                >
                  Refazer fotos do rosto
                </button>
              )}

              <button
                type="button"
                className={styles["btn-secondary"]}
                disabled={saving}
                onClick={() => {
                  shutdownCamera();
                  setCaptureError("");
                  setCaptureErrorStatus(null);
                  setStep("FORM");
                }}
              >
                Voltar e editar dados
              </button>
            </div>
          </section>
        )}

        {!loadingContext && !linkBlockedMsg && context && step === "SUCCESS" && savedPerson && (
          <section className={`${styles.card} ${styles["card-success"]}`} aria-live="polite">
            <div className={styles["success-icon"]} aria-hidden="true">
              ✓
            </div>
            <div className={styles["step-header"]} style={{ alignItems: "center" }}>
              <span className={styles["step-badge"]}>Cadastro concluído</span>
              <h1>{savedPerson.nome_completo}</h1>
              <p className={styles.lead}>
                Colaborador cadastrado com sucesso e pronto para embarcar usando reconhecimento facial.
              </p>
            </div>

            <div className={styles["success-details"]}>
              {savedPerson.setor_trabalho && (
                <span className={styles["success-tag"]}>Setor: {savedPerson.setor_trabalho}</span>
              )}
              <span className={styles["success-tag"]}>
                {savedPerson.quantidade_templates} poses salvas
              </span>
            </div>

            <button
              type="button"
              className={styles["btn-primary"]}
              onClick={handleStartNextPerson}
            >
              Cadastrar próximo funcionário
            </button>
          </section>
        )}
      </div>
    </div>
  );
}
