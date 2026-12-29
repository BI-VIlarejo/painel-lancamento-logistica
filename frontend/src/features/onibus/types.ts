/**
 * Contratos TypeScript do módulo Controle do Ônibus (Portal RH e Terminal PWA).
 *
 * Espelha os schemas Pydantic de `backend/app/modules/onibus/schemas.py`, mantendo
 * separação entre payloads administrativos (`/onibus/*`) e operacionais do celular
 * embarcado (`/onibus/terminal/*`).
 */

export type OnibusSentido = "ENTRADA" | "SAIDA";
export type OnibusBiometriaSituacao = "PENDENTE" | "CADASTRADA" | "RECUSADA";
export type OnibusPessoaPapelFiltro = "TODOS" | "PASSAGEIRO" | "MOTORISTA";
export type OnibusCsvRowAction = "CRIAR" | "ATUALIZAR" | "REATIVAR" | "ERRO";

export type OnibusVeiculo = {
  id_veiculo: number;
  codigo_veiculo: string;
  nome: string;
  placa: string | null;
  cobli_vehicle_id?: string | null;
  cobli_device_id?: string | null;
  capacidade: number | null;
  ativo: boolean;
  criado_em: string;
  atualizado_em: string;
};

export type OnibusVeiculoCreate = {
  nome: string;
  placa?: string | null;
  capacidade?: number | null;
};

export type OnibusVeiculoUpdate = {
  nome?: string;
  placa?: string | null;
  capacidade?: number | null;
  ativo?: boolean;
};

export type OnibusRota = {
  id_rota: number;
  codigo_rota: string;
  nome: string;
  sentido_padrao: OnibusSentido;
  pontos: string | null;
  horario_previsto: string | null;
  distancia_km: string | number;
  ativo: boolean;
  criado_em: string;
  atualizado_em: string;
};

export type OnibusRotaCreate = {
  nome: string;
  sentido_padrao: OnibusSentido;
  pontos?: string | null;
  horario_previsto?: string | null;
  distancia_km: string | number;
};

export type OnibusRotaUpdate = {
  nome?: string;
  sentido_padrao?: OnibusSentido;
  pontos?: string | null;
  horario_previsto?: string | null;
  distancia_km?: string | number;
  ativo?: boolean;
};

export type OnibusTerminal = {
  id_terminal: number;
  codigo_terminal: string;
  id_veiculo: number | null;
  nome_veiculo: string | null;
  apelido: string;
  pareado: boolean;
  pareado_em: string | null;
  possui_codigo_pareamento?: boolean;
  pareamento_expira_em: string | null;
  ultimo_contato_em: string | null;
  versao_modelo_facial: string | null;
  ativo: boolean;
  criado_em: string;
  atualizado_em: string;
};

export type OnibusTerminalCreate = {
  apelido: string;
  id_veiculo?: number | null;
};

export type OnibusTerminalUpdate = {
  apelido?: string;
  id_veiculo?: number | null;
  ativo?: boolean;
};

export type OnibusPairingCodeResponse = {
  id_terminal: number;
  codigo_terminal: string;
  apelido: string;
  codigo_pareamento: string;
  expira_em: string | null;
  reutilizavel?: boolean;
};

export type OnibusPessoa = {
  id_pessoa: number;
  codigo_pessoa: string;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  eh_passageiro: boolean;
  eh_motorista: boolean;
  possui_pin: boolean;
  id_rota_habitual: number | null;
  nome_rota_habitual: string | null;
  biometria_situacao: OnibusBiometriaSituacao;
  quantidade_templates: number;
  termo_lgpd_versao: string | null;
  termo_lgpd_registrado_em: string | null;
  ativo: boolean;
  criado_em: string;
  atualizado_em: string;
};

export type OnibusPessoaPage = {
  items: OnibusPessoa[];
  total: number;
  limit: number;
  offset: number;
};

export type OnibusPessoaListFilters = {
  ativo?: boolean;
  papel?: OnibusPessoaPapelFiltro;
  biometria_situacao?: OnibusBiometriaSituacao;
  busca?: string;
  limit?: number;
  offset?: number;
};

export type OnibusPessoaCreate = {
  nome_completo: string;
  matricula?: string | null;
  setor_trabalho?: string | null;
  eh_passageiro: boolean;
  eh_motorista: boolean;
  id_rota_habitual?: number | null;
};

export type OnibusPessoaUpdate = {
  nome_completo?: string;
  matricula?: string;
  setor_trabalho?: string | null;
  eh_passageiro?: boolean;
  eh_motorista?: boolean;
  id_rota_habitual?: number | null;
  ativo?: boolean;
};

export type OnibusPessoaPinInput = {
  pin: string;
};

export type OnibusPessoaCsvRowInput = {
  linha: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho?: string | null;
  eh_passageiro: boolean;
  eh_motorista: boolean;
};

export type OnibusPessoaCsvImportRequest = {
  confirmar: boolean;
  reativar_inativos: boolean;
  itens: OnibusPessoaCsvRowInput[];
};

export type OnibusPessoaCsvRowResult = {
  linha: number;
  matricula: string;
  nome_completo: string;
  acao: OnibusCsvRowAction;
  motivo: string | null;
};

export type OnibusPessoaCsvImportResponse = {
  confirmado: boolean;
  total_linhas: number;
  a_criar: number;
  a_atualizar: number;
  a_reativar: number;
  erros: number;
  itens: OnibusPessoaCsvRowResult[];
};

export type OnibusBiometriaUpsertRequest = {
  imagens_base64?: string[];
  vetores?: number[][];
  versao_modelo: string;
  qualidade?: number[];
  termo_lgpd_versao: string;
};

export type OnibusBiometriaRecusaRequest = {
  termo_lgpd_versao: string;
};

export type OnibusBiometriaTesteRequest = {
  imagens_base64?: [string, string];
  leituras?: [number[], number[]];
  versao_modelo: string;
};

export type OnibusBiometriaTesteResponse = {
  reconhecido: boolean;
  corresponde_a_pessoa: boolean;
  status: "RECONHECIDO" | "NAO_RECONHECIDO" | "AMBIGUO" | "LEITURAS_DIVERGENTES";
  distancia_melhor: number | null;
  distancia_segunda: number | null;
  nome_reconhecido: string | null;
  mensagem: string;
};

export type OnibusTerminalPairResponse = {
  token_terminal: string;
  id_terminal: number;
  codigo_terminal: string;
  apelido: string;
  id_veiculo: number | null;
  nome_veiculo: string | null;
};

export type OnibusTerminalRotaItem = {
  id_rota: number;
  nome: string;
  sentido_padrao: OnibusSentido;
  horario_previsto: string | null;
  distancia_km: string | number;
  pontos: string | null;
};

export type OnibusTerminalViagemAberta = {
  id_viagem: number;
  codigo_viagem: string;
  id_rota: number | null;
  nome_rota: string | null;
  sentido: OnibusSentido | null;
  id_pessoa_motorista: number;
  nome_motorista: string;
  abertura_por: string;
  iniciada_em: string;
  fecha_automatico_em: string;
  a_bordo_count: number;
  pendentes_count: number;
};

export type OnibusTerminalConfig = {
  versao_modelo_facial: string;
  limiar_facial: number;
  margem_facial: number;
  fechamento_automatico_min: number;
  aviso_encerramento_min: number;
  max_tentativas_embarque: number;
  max_tentativas_motorista: number;
  tempo_leitura_segundos: number;
};

export type OnibusTerminalContext = {
  id_terminal: number;
  codigo_terminal: string;
  apelido: string;
  id_veiculo: number | null;
  nome_veiculo: string | null;
  viagem_aberta: OnibusTerminalViagemAberta | null;
  rotas_ativas: OnibusTerminalRotaItem[];
  configuracao: OnibusTerminalConfig;
  servidor_em: string;
};

export type OnibusTerminalDriverConfirmResponse = {
  reconhecido: boolean;
  id_pessoa: number | null;
  nome_completo: string | null;
  metodo: "FACIAL" | "PIN" | null;
  token_motorista: string | null;
  expira_em_segundos: number | null;
  motivo: string | null;
};

export type OnibusUniversalCadastroPinStatus = {
  disponivel: boolean;
  configurado: boolean;
  atualizado_em: string | null;
  atualizado_por_nome: string | null;
};

export type OnibusTerminalUniversalPinAuthResponse = {
  autorizado: boolean;
  token_autorizacao: string;
  expira_em_segundos: number;
};

export type OnibusTerminalRegisterDriverRequest = {
  token_autorizacao: string;
  nome_completo: string;
  pin?: string | null;
  eh_passageiro?: boolean;
  imagens_base64?: string[];
  vetores?: number[][];
  qualidade?: number[];
  versao_modelo: string;
  termo_lgpd_versao?: string;
};

export type OnibusTerminalRegisterDriverResponse = {
  id_pessoa: number;
  codigo_pessoa: string;
  nome_completo: string;
  matricula: string;
  eh_passageiro: boolean;
  possui_pin: boolean;
  quantidade_templates: number;
  termo_lgpd_versao: string;
};

export type OnibusTerminalOpenTripRequest = {
  token_motorista: string;
  id_rota?: number | null;
  sentido?: OnibusSentido | null;
  lat?: string | null;
  lng?: string | null;
  precisao_m?: string | null;
  chave_idempotencia: string;
};

export type OnibusTerminalBoardRequest = {
  imagens_base64?: [string, string];
  leituras?: [number[], number[]];
  versao_modelo: string;
  lat?: string | null;
  lng?: string | null;
  precisao_m?: string | null;
  capturado_em?: string | null;
  duracao_ms?: number | null;
  evidencia_jpeg?: string | null;
  chave_idempotencia: string;
  gerar_pendencia?: boolean;
};

export type OnibusTerminalBoardResponse = {
  status: "REGISTRADO" | "JA_REGISTRADO";
  codigo_embarque: string;
  id_pessoa: number;
  nome_completo: string;
  embarque_em: string;
  a_bordo_count: number;
  fechou_embarque_anterior: boolean;
};

export type OnibusTerminalABordoItem = {
  codigo_embarque: string;
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho?: string | null;
  embarque_em: string;
  origem: string;
  registrado_offline: boolean;
};

export type OnibusTerminalCloseTripRequest = {
  token_motorista: string;
  lat?: string | null;
  lng?: string | null;
};

export type OnibusTerminalCloseTripResponse = {
  codigo_viagem: string;
  iniciada_em: string;
  encerrada_em: string;
  duracao_minutos: number;
  total_passageiros: number;
  pendentes_count: number;
  distancia_km: string | number | null;
};

export type OnibusTerminalSyncItemTipo =
  | "ABRIR_VIAGEM"
  | "EMBARQUE"
  | "ENCERRAR_VIAGEM"
  | "CADASTRAR_PASSAGEIRO"
  | "CADASTRAR_MOTORISTA";

export type OnibusTerminalSyncItem = {
  tipo: OnibusTerminalSyncItemTipo;
  chave_idempotencia: string;
  capturado_em: string;
  imagens_base64?: string[] | null;
  imagens_motorista_base64?: [string, string] | null;
  leituras?: [number[], number[]] | null;
  leituras_motorista?: [number[], number[]] | null;
  vetores?: number[][] | null;
  qualidade?: number[] | null;
  versao_modelo?: string | null;
  matricula_motorista?: string | null;
  pin_motorista?: string | null;
  nome_completo?: string | null;
  pin_universal_cadastro?: string | null;
  pin_novo_motorista?: string | null;
  eh_passageiro?: boolean | null;
  termo_lgpd_versao?: string | null;
  id_rota?: number | null;
  sentido?: OnibusSentido | null;
  lat?: string | null;
  lng?: string | null;
  precisao_m?: string | null;
  duracao_ms?: number | null;
  evidencia_jpeg?: string | null;
};

export type OnibusTerminalSyncResponse = {
  processados: number;
  ja_processados: number;
  recusados: number;
  itens: Array<{
    chave_idempotencia: string;
    tipo: OnibusTerminalSyncItemTipo;
    status: "PROCESSADO" | "JA_PROCESSADO" | "RECUSADO";
    codigo_erro: string | null;
    mensagem: string | null;
    matricula?: string | null;
  }>;
};

export type OnibusPessoaSearchItem = {
  id_pessoa: number;
  codigo_pessoa: string;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  biometria_situacao: OnibusBiometriaSituacao;
};

export type OnibusMotivoManual = "NAO_RECONHECIDO" | "SEM_BIOMETRIA" | "FALHA_TERMINAL" | "OUTRO";
export type OnibusTentativaSituacao = "PENDENTE" | "REGISTRADA" | "DESCARTADA" | "VENCIDA";
export type OnibusPendenciaSituacaoFiltro = OnibusTentativaSituacao | "TODAS";
export type OnibusViagemStatusFiltro = "TODAS" | "ABERTA" | "ENCERRADA" | "FECHADA_AUTOMATICO";
export type OnibusPessoaUsoSort = "viagens_desc" | "viagens_asc" | "nome_asc" | "ultima_desc";

export type OnibusPainelABordoItem = {
  codigo_embarque: string;
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  embarque_em: string;
  origem: string;
  motivo_manual: string | null;
  registrado_offline: boolean;
  sem_localizacao: boolean;
};

export type OnibusPainelViagemItem = {
  id_viagem: number;
  codigo_viagem: string;
  id_veiculo: number;
  nome_veiculo: string;
  placa_veiculo: string | null;
  id_rota: number | null;
  nome_rota: string | null;
  sentido: OnibusSentido | null;
  distancia_km: string | number | null;
  id_pessoa_motorista: number;
  nome_motorista: string;
  abertura_por: string;
  iniciada_em: string;
  fecha_automatico_em: string;
  a_bordo_count: number;
  pendentes_viagem_count: number;
  terminal_apelido: string | null;
  terminal_ultimo_contato_em: string | null;
  terminal_online: boolean;
  a_bordo: OnibusPainelABordoItem[];
};

export type OnibusPainelTerminalItem = {
  id_terminal: number;
  codigo_terminal: string;
  apelido: string;
  id_veiculo: number | null;
  nome_veiculo: string | null;
  pareado: boolean;
  online: boolean;
  ultimo_contato_em: string | null;
  versao_modelo_facial: string | null;
  viagem_aberta_codigo: string | null;
};

export type OnibusPainelKpisDia = {
  viagens_abertas: number;
  viagens_concluidas_hoje: number;
  colaboradores_a_bordo: number;
  embarques_hoje: number;
  embarques_faciais_hoje: number;
  embarques_manuais_hoje: number;
  pendencias_abertas: number;
};

export type OnibusPainelResponse = {
  atualizado_em: string;
  pendentes_reconhecimento_count: number;
  kpis_dia: OnibusPainelKpisDia;
  viagens_abertas: OnibusPainelViagemItem[];
  terminais: OnibusPainelTerminalItem[];
};

export type OnibusPendenciaSugestao = {
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  distancia: string | number | null;
  origem_sugestao: "CANDIDATO_1" | "CANDIDATO_2" | "ROTA_HABITUAL";
  ja_embarcou_na_viagem: boolean;
};

export type OnibusPendenciaItem = {
  id_tentativa: number;
  ocorrida_em: string;
  motivo: string;
  situacao: OnibusTentativaSituacao;
  id_viagem: number | null;
  codigo_viagem: string | null;
  viagem_iniciada_em: string | null;
  viagem_encerrada_em: string | null;
  id_veiculo: number | null;
  nome_veiculo: string | null;
  nome_rota: string | null;
  sentido: OnibusSentido | null;
  nome_motorista: string | null;
  terminal_apelido: string | null;
  id_evidencia: number | null;
  evidencia_disponivel: boolean;
  distancia_melhor: string | number | null;
  distancia_segunda: string | number | null;
  duracao_ms: number | null;
  latitude: string | number | null;
  longitude: string | number | null;
  precisao_m: string | number | null;
  resolvida_em: string | null;
  resolvida_por_nome: string | null;
  motivo_descarte: string | null;
  prazo_expira_em: string | null;
  fora_do_prazo_24h: boolean;
  sugestoes: OnibusPendenciaSugestao[];
};

export type OnibusPendenciaPage = {
  items: OnibusPendenciaItem[];
  total: number;
  limit: number;
  offset: number;
};

export type OnibusPendenciaListFilters = {
  situacao?: OnibusPendenciaSituacaoFiltro;
  id_viagem?: number;
  limit?: number;
  offset?: number;
};

export type OnibusPendenciaRegistrarRequest = {
  id_pessoa: number;
  motivo_manual: OnibusMotivoManual;
  motivo_manual_texto?: string | null;
};

export type OnibusPendenciaDescartarRequest = {
  motivo: string;
};

export type OnibusRegistroManualAvulsoRequest = {
  id_pessoa: number;
  embarque_em: string;
  motivo_manual: OnibusMotivoManual;
  motivo_manual_texto?: string | null;
  chave_idempotencia?: string;
};

export type OnibusRegistroManualResponse = {
  codigo_embarque: string;
  codigo_viagem: string;
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  origem: string;
  motivo_manual: string;
  embarque_em: string;
  fechou_embarque_anterior: boolean;
  id_tentativa_origem: number | null;
};

export type OnibusGestaoOpenTripRequest = {
  id_veiculo: number;
  id_rota?: number | null;
  sentido?: OnibusSentido | null;
  id_pessoa_motorista: number;
  motivo: string;
  chave_idempotencia?: string;
};

export type OnibusGestaoCloseTripRequest = {
  motivo: string;
};

export type OnibusViagemSummaryItem = {
  id_viagem: number;
  codigo_viagem: string;
  id_veiculo: number;
  nome_veiculo: string;
  placa_veiculo: string | null;
  id_rota: number | null;
  nome_rota: string | null;
  horario_previsto_rota: string | null;
  sentido: OnibusSentido | null;
  distancia_km: string | number | null;
  id_pessoa_motorista: number;
  nome_motorista: string;
  abertura_por: string;
  aberta_offline: boolean;
  iniciada_em: string;
  encerrada_em: string | null;
  encerrada_por: string | null;
  encerramento_por: string | null;
  motivo_encerramento: string | null;
  fechada_automaticamente: boolean;
  duracao_minutos: number | null;
  total_embarques: number;
  embarques_faciais: number;
  embarques_manuais: number;
  a_bordo_count: number;
  pendentes_count: number;
};

export type OnibusViagemPage = {
  items: OnibusViagemSummaryItem[];
  total: number;
  limit: number;
  offset: number;
};

export type OnibusViagemListFilters = {
  de?: string;
  ate?: string;
  id_veiculo?: number;
  id_rota?: number;
  sem_rota?: boolean;
  sentido?: OnibusSentido;
  status?: OnibusViagemStatusFiltro;
  limit?: number;
  offset?: number;
};

export type OnibusViagemEmbarqueItem = {
  id_embarque: number;
  codigo_embarque: string;
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  origem: string;
  embarque_em: string;
  saida_em: string | null;
  modo_saida: string | null;
  registrado_offline: boolean;
  distancia_facial: string | number | null;
  duracao_ms: number | null;
  id_evidencia: number | null;
  evidencia_disponivel: boolean;
  usuario_registro_nome: string | null;
  motivo_manual: string | null;
  motivo_manual_texto: string | null;
  latitude: string | number | null;
  longitude: string | number | null;
  precisao_m: string | number | null;
  sem_localizacao: boolean;
};

export type OnibusViagemEventoItem = {
  id_evento: number;
  entidade_tipo: string;
  tipo_evento: string;
  ator_nome: string | null;
  ocorrido_em: string;
  detalhes: Record<string, unknown>;
};

export type OnibusViagemDetailResponse = {
  viagem: OnibusViagemSummaryItem;
  inicio_lat: string | number | null;
  inicio_lng: string | number | null;
  inicio_precisao_m: string | number | null;
  fim_lat: string | number | null;
  fim_lng: string | number | null;
  encerrada_por_usuario_nome: string | null;
  pode_registrar_manual: boolean;
  prazo_manual_ate: string | null;
  embarques: OnibusViagemEmbarqueItem[];
  tentativas: OnibusPendenciaItem[];
  eventos: OnibusViagemEventoItem[];
};

export type OnibusTrajetoStatus =
  | "SINCRONIZADO"
  | "AO_VIVO"
  | "SEM_PONTOS"
  | "NAO_CONFIGURADO"
  | "VEICULO_NAO_VINCULADO"
  | "ERRO_COBLI";

export type OnibusTrajetoPonto = {
  lat: number;
  lng: number;
  capturado_em: string | null;
  velocidade_kmh: number | null;
};

export type OnibusTrajetoParada = {
  lat: number;
  lng: number;
  inicio_em: string | null;
  duracao_seg: number | null;
  cercas: string[];
};

export type OnibusTrajetoPosicaoAtual = {
  lat: number;
  lng: number;
  velocidade_kmh: number | null;
  ignicao_ligada: boolean | null;
  direcao: number | null;
  atualizado_em: string | null;
  gps_ativo: boolean | null;
};

export type OnibusViagemTrajetoResponse = {
  codigo_viagem: string;
  disponivel: boolean;
  ao_vivo: boolean;
  status: OnibusTrajetoStatus;
  mensagem: string | null;
  fonte: string;
  cobli_vehicle_id: string | null;
  cobli_device_id: string | null;
  janela_inicio_em: string | null;
  janela_fim_em: string | null;
  sincronizado_em: string | null;
  distancia_km: string | number | null;
  velocidade_media_kmh: string | number | null;
  velocidade_max_kmh: string | number | null;
  pontos_count: number;
  paradas_count: number;
  pontos: OnibusTrajetoPonto[];
  paradas: OnibusTrajetoParada[];
  posicao_atual: OnibusTrajetoPosicaoAtual | null;
};

export type OnibusPessoaUsoItem = {
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  biometria_situacao: OnibusBiometriaSituacao;
  ativo: boolean;
  total_embarques: number;
  embarques_faciais: number;
  embarques_manuais: number;
  ultima_viagem_em: string | null;
};

export type OnibusPessoaUsoPage = {
  items: OnibusPessoaUsoItem[];
  total: number;
  media_viagens_por_colaborador: number;
  limit: number;
  offset: number;
};

export type OnibusPessoaUsoFilters = {
  de?: string;
  ate?: string;
  id_rota?: number;
  sem_rota?: boolean;
  sentido?: OnibusSentido;
  id_pessoa?: number;
  busca?: string;
  ordenacao?: OnibusPessoaUsoSort;
  limit?: number;
  offset?: number;
};

export type OnibusPessoaEmbarqueItem = {
  codigo_embarque: string;
  codigo_viagem: string;
  nome_veiculo: string;
  nome_rota: string | null;
  sentido: OnibusSentido | null;
  embarque_em: string;
  saida_em: string | null;
  modo_saida: string | null;
  origem: string;
  motivo_manual: string | null;
  registrado_offline: boolean;
  sem_localizacao: boolean;
  id_evidencia: number | null;
  evidencia_disponivel: boolean;
};

export type OnibusPessoaEmbarquePage = {
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  biometria_situacao: OnibusBiometriaSituacao;
  items: OnibusPessoaEmbarqueItem[];
  total: number;
  limit: number;
  offset: number;
};

export type OnibusSemBiometriaItem = {
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  biometria_situacao: OnibusBiometriaSituacao;
  embarques_manuais_periodo: number;
};

export type OnibusIndicadoresCadastrados = {
  total_ativos: number;
  com_biometria: number;
  sem_biometria_pendente: number;
  sem_biometria_recusada: number;
  cobertura_percentual: number;
  sem_biometria_lista: OnibusSemBiometriaItem[];
};

export type OnibusIndicadoresViagens = {
  total_feitas: number;
  encerradas_motorista: number;
  encerradas_gestao: number;
  fechadas_automaticamente: number;
  abertas_no_periodo: number;
};

export type OnibusIndicadoresEmbarques = {
  total: number;
  faciais: number;
  manuais: number;
  taxa_facial_percentual: number;
  ocupacao_media_por_viagem: number;
  colaboradores_distintos_periodo: number;
  media_colaboradores_por_dia: number;
  media_viagens_por_colaborador: number;
};

export type OnibusIndicadorDiaItem = {
  data: string;
  viagens_feitas: number;
  fechadas_automaticamente: number;
  colaboradores_distintos: number;
  embarques: number;
  embarques_faciais: number;
  embarques_manuais: number;
  km_total: string | number;
};

export type OnibusIndicadorRotaItem = {
  id_rota: number | null;
  nome_rota: string;
  horario_previsto: string | null;
  sentido_padrao: OnibusSentido | null;
  viagens_feitas: number;
  embarques: number;
  colaboradores_distintos: number;
  ocupacao_media: number;
  km_total: string | number;
};

export type OnibusIndicadoresResponse = {
  periodo_de: string;
  periodo_ate: string;
  cadastrados: OnibusIndicadoresCadastrados;
  viagens: OnibusIndicadoresViagens;
  embarques: OnibusIndicadoresEmbarques;
  km_total: string | number;
  por_dia: OnibusIndicadorDiaItem[];
  por_rota: OnibusIndicadorRotaItem[];
  por_colaborador: OnibusPessoaUsoItem[];
  manuais_sem_biometria: OnibusSemBiometriaItem[];
};

export type OnibusIndicadoresFilters = {
  de?: string;
  ate?: string;
  id_rota?: number;
  sem_rota?: boolean;
  sentido?: OnibusSentido;
  id_pessoa?: number;
};

export type OnibusIndicadorEmbarqueItem = {
  codigo_embarque: string;
  codigo_viagem: string;
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  nome_veiculo: string;
  placa_veiculo: string | null;
  nome_rota: string | null;
  sentido: OnibusSentido | null;
  nome_motorista: string | null;
  embarque_em: string;
  saida_em: string | null;
  modo_saida: string | null;
  origem: string;
  motivo_manual: string | null;
  registrado_offline: boolean;
  sem_localizacao: boolean;
  id_evidencia: number | null;
  evidencia_disponivel: boolean;
};

export type OnibusIndicadorEmbarquePage = {
  items: OnibusIndicadorEmbarqueItem[];
  total: number;
  colaboradores_distintos: number;
  limit: number;
  offset: number;
};

export type OnibusIndicadorEmbarqueFilters = {
  de?: string;
  ate?: string;
  id_rota?: number;
  sem_rota?: boolean;
  sentido?: OnibusSentido;
  id_pessoa?: number;
  busca?: string;
  limit?: number;
  offset?: number;
};

export type OnibusContagemMotivoItem = {
  motivo: string;
  quantidade: number;
  percentual: number;
};

export type OnibusMetricaDiaItem = {
  data: string;
  embarques_faciais: number;
  embarques_manuais: number;
  recusas: number;
  ambiguos: number;
  tempo_medio_ms: number | null;
  registros_offline: number;
};

export type OnibusMetricaVeiculoItem = {
  id_veiculo: number | null;
  nome_veiculo: string;
  viagens: number;
  embarques_faciais: number;
  embarques_manuais: number;
  recusas: number;
  tempo_medio_ms: number | null;
};

export type OnibusMetricaHorarioItem = {
  horario_label: string;
  viagens: number;
  embarques_faciais: number;
  embarques_manuais: number;
  tempo_medio_ms: number | null;
  tempo_total_embarque_medio_seg: number | null;
};

export type OnibusFalhaRepetidaItem = {
  id_pessoa: number;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  biometria_situacao: OnibusBiometriaSituacao;
  ocorrencias_falha: number;
  viagens_com_falha: number;
  ultima_ocorrencia_em: string | null;
};

export type OnibusMetricasResumo = {
  total_embarques: number;
  embarques_faciais: number;
  embarques_manuais: number;
  taxa_reconhecimento_facial_pct: number;
  total_recusas: number;
  recusas_nao_reconhecido: number;
  recusas_ambiguo: number;
  recusas_leituras_divergentes: number;
  taxa_primeira_tentativa_pct: number;
  taxa_ate_terceira_tentativa_pct: number;
  tempo_medio_ms: number | null;
  registros_offline: number;
  terminais_sem_contato: number;
};

export type OnibusMetricasReconhecimentoResponse = {
  periodo_de: string;
  periodo_ate: string;
  resumo: OnibusMetricasResumo;
  manuais_por_motivo: OnibusContagemMotivoItem[];
  recusas_por_motivo: OnibusContagemMotivoItem[];
  por_dia: OnibusMetricaDiaItem[];
  por_veiculo: OnibusMetricaVeiculoItem[];
  por_horario: OnibusMetricaHorarioItem[];
  falhas_repetidas: OnibusFalhaRepetidaItem[];
};

export type OnibusTentativaListFilters = {
  de?: string;
  ate?: string;
  motivo?: string;
  situacao?: OnibusTentativaSituacao;
  id_veiculo?: number;
  limit?: number;
  offset?: number;
};

export type OnibusMetricasFilters = {
  de?: string;
  ate?: string;
  id_veiculo?: number;
};

export type OnibusConviteGestor = {
  id_convite: number;
  codigo_convite: string;
  nome_gestor: string;
  setor_trabalho: string | null;
  id_rota_padrao: number | null;
  nome_rota_padrao: string | null;
  ativo: boolean;
  expira_em: string | null;
  revogado_em: string | null;
  ultimo_uso_em: string | null;
  total_cadastros: number;
  criado_por_nome: string | null;
  criado_em: string;
  atualizado_em: string;
};

export type OnibusConviteGestorCreate = {
  nome_gestor: string;
  setor_trabalho?: string | null;
  id_rota_padrao?: number | null;
  expira_em_dias?: number | null;
};

export type OnibusConviteGestorEmitido = {
  convite: OnibusConviteGestor;
  token_acesso: string;
  caminho_relativo: string;
};

export type OnibusCadastroGestorContext = {
  nome_gestor: string;
  setor_trabalho: string | null;
  setor_travado: boolean;
  id_rota_padrao: number | null;
  nome_rota_padrao: string | null;
  expira_em: string | null;
  rotas: OnibusTerminalRotaItem[];
  versao_modelo_facial: string;
  termo_lgpd_versao_padrao: string;
};

export type OnibusCadastroGestorPessoaRequest = {
  nome_completo: string;
  matricula?: string | null;
  setor_trabalho?: string | null;
  id_rota_habitual?: number | null;
  imagens_base64: string[];
  qualidade?: number[];
  versao_modelo: string;
  termo_lgpd_versao: string;
};

export type OnibusCadastroGestorPessoaResponse = {
  id_pessoa: number;
  codigo_pessoa: string;
  nome_completo: string;
  matricula: string;
  setor_trabalho: string | null;
  id_rota_habitual: number | null;
  nome_rota_habitual: string | null;
  quantidade_templates: number;
  termo_lgpd_versao: string;
};
