/** A slot the editorial agent fills with a library clip (or a shot request). */
export interface ClipSlotDef {
  id: string;
  /** What footage belongs here — also the shot-request description seed. */
  description: string;
  minSeconds: number;
  maxSeconds: number;
  required: boolean;
  /** Keep the clip's own audio at full volume even when a music bed is present (talking heads). */
  preserveAudio?: boolean;
}

/** A text overlay whose placement/timing the template owns; the agent only supplies the string. */
export interface TextSlotDef {
  id: string;
  description: string;
  maxChars: number;
  startSeconds: number;
  lengthSeconds: number;
  fontSizePx: number;
  /** Vertical position as percent from top (0–100). Horizontal is always centered. */
  yPercent: number;
}

export interface ContentTemplate {
  id: string;
  name: string;
  /** Shown to the editorial agent so it can pick appropriately. */
  description: string;
  clipSlots: ClipSlotDef[];
  textSlots: TextSlotDef[];
}
