import type { Locale } from "@/i18n/dictionaries";

/** Shapes mirror SPEC §4 (Supabase tables) so the backend can slot in later. */
export type SourceKind = "note" | "pdf" | "image" | "exam";

export interface Source {
  id: string;
  kind: SourceKind;
  title: string;
  body?: string;
  status: "ready" | "processing" | "error";
  /** Ingestion error (`fuentes.error_ingesta`) when `status === "error"`. */
  error?: string | null;
  /** Stored tags (`fuentes.tags`, Obsidian-style `#tag`); undefined when none. */
  tags?: string[];
}

export interface Topic {
  id: string;
  title: string;
  sources: Source[];
}

export interface Subject {
  id: string;
  name: string;
  description: string;
  color: string;
  topics: Topic[];
}

const functionsNote = `# Functions

A **function** assigns exactly one output to each input.

- Domain: set of possible inputs
- Range: set of produced outputs

Related: [[Limits]] — a function can approach a value without reaching it.

![Diagram](embeds/axis.png)`;

const limitsNote = `# Limits

The limit of f(x) as x approaches a is the value f gets arbitrarily close to.

Back to [[Functions]] for the base definition.`;

export const seedSubjects: Subject[] = [
  {
    id: "algebra",
    name: "Algebra I",
    description: "Functions, limits and derivatives",
    color: "#2563eb",
    topics: [
      {
        id: "functions",
        title: "Functions",
        sources: [
          { id: "fn-note", kind: "note", title: "Functions", body: functionsNote, status: "ready" },
          { id: "fn-pdf", kind: "pdf", title: "Lecture slides — Functions.pdf", status: "ready" },
        ],
      },
      {
        id: "limits",
        title: "Limits",
        sources: [
          { id: "lim-note", kind: "note", title: "Limits", body: limitsNote, status: "ready" },
          { id: "lim-exam", kind: "exam", title: "Midterm attempt (photo)", status: "ready" },
        ],
      },
    ],
  },
  {
    id: "history",
    name: "World History",
    description: "20th century",
    color: "#b45309",
    topics: [
      {
        id: "wwii",
        title: "World War II",
        sources: [
          {
            id: "ww-note",
            kind: "note",
            title: "Causes",
            body: "# Causes\n\n- Treaty of Versailles\n- Rise of extremist parties",
            status: "ready",
          },
        ],
      },
    ],
  },
];

export interface DemoQuestion {
  id: string;
  type: "mcq" | "vf" | "fill";
  prompt: string;
  options?: string[];
  answer: string;
  accepted?: string[];
  explanation: string;
  concept: string;
}

const questions: Record<Locale, DemoQuestion[]> = {
  en: [
    {
      id: "q1",
      type: "mcq",
      prompt: "What is the domain of a function?",
      options: ["The set of outputs", "The set of inputs", "The maximum value", "The slope"],
      answer: "The set of inputs",
      explanation: "Domain = set of possible inputs; range = set of outputs.",
      concept: "domain of a function",
    },
    {
      id: "q2",
      type: "vf",
      prompt: "True or false: a function can assign two different outputs to the same input.",
      options: ["True", "False"],
      answer: "False",
      explanation: "Each input maps to exactly one output.",
      concept: "function definition",
    },
    {
      id: "q3",
      type: "fill",
      prompt: "A function assigns exactly one ____ to each input.",
      answer: "output",
      accepted: ["output", "value"],
      explanation: "From the Functions note: exactly one output per input.",
      concept: "function definition",
    },
  ],
  es: [
    {
      id: "q1",
      type: "mcq",
      prompt: "¿Qué es el dominio de una función?",
      options: ["El conjunto de salidas", "El conjunto de entradas", "El valor máximo", "La pendiente"],
      answer: "El conjunto de entradas",
      explanation: "Dominio = conjunto de entradas posibles; rango = conjunto de salidas.",
      concept: "dominio de una función",
    },
    {
      id: "q2",
      type: "vf",
      prompt: "¿Verdadero o falso? Una función puede asignar dos salidas distintas a la misma entrada.",
      options: ["Verdadero", "Falso"],
      answer: "Falso",
      explanation: "Cada entrada se asigna a exactamente una salida.",
      concept: "definición de función",
    },
    {
      id: "q3",
      type: "fill",
      prompt: "Una función asigna exactamente una ____ a cada entrada.",
      answer: "salida",
      accepted: ["salida", "valor"],
      explanation: "De la nota de Funciones: exactamente una salida por entrada.",
      concept: "definición de función",
    },
  ],
};

export function getDemoQuestions(locale: Locale): DemoQuestion[] {
  return questions[locale];
}

export interface PatternRow {
  concept: string;
  topic: string;
  occurrences: number;
  distinctAttempts: number;
  lastSeen: string;
  origins: ("quiz" | "exam")[];
}

export const seedPatterns: PatternRow[] = [
  { concept: "domain of a function", topic: "Functions", occurrences: 4, distinctAttempts: 3, lastSeen: "2026-10-02", origins: ["quiz", "exam"] },
  { concept: "limit definition", topic: "Limits", occurrences: 3, distinctAttempts: 2, lastSeen: "2026-09-28", origins: ["exam"] },
  { concept: "function definition", topic: "Functions", occurrences: 2, distinctAttempts: 2, lastSeen: "2026-09-20", origins: ["quiz"] },
];

export function normalizeTitle(title: string): string {
  return title
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();
}

export function findBacklinks(subject: Subject, sourceTitle: string): Source[] {
  const target = normalizeTitle(sourceTitle);
  const result: Source[] = [];
  for (const topic of subject.topics) {
    for (const source of topic.sources) {
      if (source.kind !== "note" || !source.body) continue;
      if (normalizeTitle(source.title) === target) continue;
      const links = [...source.body.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => normalizeTitle(m[1]));
      if (links.includes(target)) result.push(source);
    }
  }
  return result;
}
