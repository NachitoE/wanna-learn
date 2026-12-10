// Hand-written row types for the v1 schema (SPEC §4). Mirror of
// supabase/migrations/20261010000000_init_v1.sql — regenerate with
// `supabase gen types` when the schema changes.

export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type Locale = "en" | "es";
export type FuenteTipo = "nota" | "pdf" | "imagen" | "examen";
export type EstadoIngesta = "pendiente" | "procesando" | "lista" | "error";
export type QuizEstado = "generando" | "listo" | "error";
export type PreguntaTipo = "mcq" | "vf" | "fill";
export type MetodoCorreccion = "regla" | "ia";
export type ErrorOrigen = "quiz" | "examen";
export type Dificultad =
  | "facil"
  | "estandar"
  | "dificil"
  | "easy"
  | "standard"
  | "hard";

/** quizzes.config jsonb — { tipos: [...], cantidad_por_tipo: {...} } (SPEC §4). */
export interface QuizConfig {
  tipos?: PreguntaTipo[];
  cantidad_por_tipo?: Partial<Record<PreguntaTipo, number>>;
  [key: string]: Json | undefined;
}

/** pgvector values travel as strings through PostgREST. */
export type Embedding = string;

export interface MateriaRow {
  id: string;
  user_id: string;
  nombre: string;
  descripcion: string | null;
  color: string | null;
  created_at: string;
  updated_at: string;
}

export interface TemaRow {
  id: string;
  materia_id: string;
  user_id: string;
  titulo: string;
  orden: number;
  created_at: string;
  updated_at: string;
}

export interface FuenteRow {
  id: string;
  tema_id: string | null;
  materia_id: string;
  user_id: string;
  tipo: FuenteTipo;
  titulo: string;
  storage_path: string | null;
  md_content: string | null;
  extracted_md: string | null;
  estado_ingesta: EstadoIngesta;
  error_ingesta: string | null;
  created_at: string;
  updated_at: string;
}

export interface NotaLinkRow {
  id: string;
  fuente_id: string;
  user_id: string;
  materia_id: string;
  target_titulo_normalizado: string;
  created_at: string;
}

export interface ChunkRow {
  id: string;
  fuente_id: string;
  tema_id: string | null;
  materia_id: string;
  user_id: string;
  contenido: string;
  orden: number;
  embedding_model: string | null;
  embedding: Embedding | null;
  created_at: string;
}

export interface UserAiConfigRow {
  user_id: string;
  locale: Locale;
  base_url: string | null;
  modelo_chat: string | null;
  modelo_vision: string | null;
  modelo_embedding: string | null;
  embedding_dim: number | null;
  api_key_cifrada: string | null;
  api_key_iv: string | null;
  created_at: string;
  updated_at: string;
}

export interface QuizRow {
  id: string;
  materia_id: string;
  user_id: string;
  titulo: string;
  dificultad: Dificultad | null;
  idioma: Locale;
  prompt_foco: string | null;
  config: QuizConfig;
  fuente_ids: string[];
  tema_ids: string[];
  estado: QuizEstado;
  error_generacion: string | null;
  created_at: string;
  updated_at: string;
}

export interface PreguntaRow {
  id: string;
  quiz_id: string;
  user_id: string;
  tipo: PreguntaTipo;
  enunciado: string;
  opciones: Json | null;
  respuesta_correcta: Json | null;
  aceptadas: Json | null;
  explicacion: string | null;
  concepto: string | null;
  chunk_ids: string[];
  orden: number;
  created_at: string;
  updated_at: string;
}

export interface IntentoRow {
  id: string;
  quiz_id: string;
  user_id: string;
  puntaje_pct: number | null;
  iniciado_en: string;
  finalizado_en: string | null;
  created_at: string;
}

export interface RespuestaIntentoRow {
  id: string;
  intento_id: string;
  pregunta_id: string;
  user_id: string;
  respuesta_usuario: Json | null;
  es_correcta: boolean | null;
  metodo_correccion: MetodoCorreccion | null;
  feedback: string | null;
  concepto: string | null;
  created_at: string;
}

export interface ErrorRow {
  id: string;
  user_id: string;
  materia_id: string;
  tema_id: string | null;
  concepto: string | null;
  origen: ErrorOrigen;
  ref_id: string | null;
  created_at: string;
}

type Table<Row> = {
  Row: Row;
  Insert: Partial<Row> & Pick<Row, Extract<keyof Row, "user_id">>;
  Update: Partial<Row>;
  Relationships: [];
};

export interface Database {
  public: {
    Tables: {
      materias: Table<MateriaRow>;
      temas: Table<TemaRow>;
      fuentes: Table<FuenteRow>;
      nota_links: Table<NotaLinkRow>;
      chunks: Table<ChunkRow>;
      user_ai_config: Table<UserAiConfigRow>;
      quizzes: Table<QuizRow>;
      preguntas: Table<PreguntaRow>;
      intentos: Table<IntentoRow>;
      respuestas_intento: Table<RespuestaIntentoRow>;
      errores: Table<ErrorRow>;
    };
    Views: Record<string, never>;
    Functions: Record<string, never>;
    Enums: {
      locale: Locale;
      fuente_tipo: FuenteTipo;
      estado_ingesta: EstadoIngesta;
      quiz_estado: QuizEstado;
      pregunta_tipo: PreguntaTipo;
      metodo_correccion: MetodoCorreccion;
      error_origen: ErrorOrigen;
    };
    CompositeTypes: Record<string, never>;
  };
}
