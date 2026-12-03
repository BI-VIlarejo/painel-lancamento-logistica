export type OnibusSentido = "ENTRADA" | "SAIDA";
export type OnibusBiometriaSituacao = "PENDENTE" | "CADASTRADA" | "RECUSADA";
export type OnibusPessoaPapelFiltro = "TODOS" | "PASSAGEIRO" | "MOTORISTA";
export type OnibusCsvRowAction = "CRIAR" | "ATUALIZAR" | "REATIVAR" | "ERRO";

export type OnibusVeiculo = {
  id_veiculo: number;
  codigo_veiculo: string;
  nome: string;
  placa: string | null;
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
  expira_em: string;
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
  matricula: string;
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
  vetores: number[][];
  versao_modelo: string;
  qualidade: number[];
  termo_lgpd_versao: string;
};

export type OnibusBiometriaRecusaRequest = {
  termo_lgpd_versao: string;
};

export type OnibusBiometriaTesteRequest = {
  leituras: [number[], number[]];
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
  sentido: OnibusSentido;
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

export type OnibusTerminalOpenTripRequest = {
  token_motorista: string;
  id_rota: number;
  sentido: OnibusSentido;
  lat: string;
  lng: string;
  precisao_m?: string | null;
  chave_idempotencia: string;
};

export type OnibusTerminalBoardRequest = {
  leituras: [number[], number[]];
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

export type OnibusTerminalSyncItem = {
  tipo: "ABRIR_VIAGEM" | "EMBARQUE" | "ENCERRAR_VIAGEM";
  chave_idempotencia: string;
  capturado_em: string;
  leituras?: [number[], number[]] | null;
  versao_modelo?: string | null;
  matricula_motorista?: string | null;
  pin_motorista?: string | null;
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
    tipo: "ABRIR_VIAGEM" | "EMBARQUE" | "ENCERRAR_VIAGEM";
    status: "PROCESSADO" | "JA_PROCESSADO" | "RECUSADO";
    codigo_erro: string | null;
    mensagem: string | null;
  }>;
};
