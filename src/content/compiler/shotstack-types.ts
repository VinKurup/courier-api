/** Minimal Shotstack Edit API shapes — only what the compiler emits. */

export interface ShotstackVideoAsset {
  type: 'video';
  src: string;
  volume?: number;
}

export interface ShotstackTextAsset {
  type: 'text';
  text: string;
  font: { family: string; size: number; color: string };
  alignment: { horizontal: 'center'; vertical: 'center' };
  background?: { color: string; opacity: number; padding: number; borderRadius: number };
  width: number;
  height: number;
}

export interface ShotstackImageAsset {
  type: 'image';
  src: string;
}

export type ShotstackAsset = ShotstackVideoAsset | ShotstackTextAsset | ShotstackImageAsset;

export interface ShotstackClip {
  asset: ShotstackAsset;
  start: number;
  length: number;
  fit?: 'cover' | 'contain';
  position?: 'center' | 'bottomRight';
  offset?: { x: number; y: number };
  opacity?: number;
}

export interface ShotstackEdit {
  timeline: {
    background: string;
    soundtrack?: { src: string; effect: 'fadeInFadeOut' };
    tracks: Array<{ clips: ShotstackClip[] }>;
  };
  output: { format: 'mp4'; size: { width: number; height: number } };
  callback?: string;
}
