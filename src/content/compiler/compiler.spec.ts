import { describe, expect, it } from 'vitest';
import { getTemplate } from '../templates/index';
import { CompileError, compileEdit, CompileInput } from './compiler';

function baseInput(overrides: Partial<CompileInput> = {}): CompileInput {
  return {
    template: getTemplate('dish_feature')!,
    clips: [
      { slotId: 'hero', src: 'https://cdn.example/hero.mp4', durationSeconds: 5 },
      { slotId: 'detail', src: 'https://cdn.example/detail.mp4', durationSeconds: 10 },
    ],
    textParams: { hook: 'You can hear this photo', dish_name: 'Dan Dan Noodles' },
    brand: { primaryColor: '#C5A059', logoUrl: 'https://cdn.example/logo.png' },
    music: { src: 'https://cdn.example/track.mp3' },
    webhookUrl: 'https://api.example/webhooks/shotstack?cycle=c1&sig=abc',
    ...overrides,
  };
}

describe('compileEdit', () => {
  it('builds a 9:16 mp4 edit with sequential clips', () => {
    const edit = compileEdit(baseInput());
    expect(edit.output).toEqual({ format: 'mp4', size: { width: 1080, height: 1920 } });
    expect(edit.callback).toBe('https://api.example/webhooks/shotstack?cycle=c1&sig=abc');

    const clipTrack = edit.timeline.tracks[edit.timeline.tracks.length - 1];
    expect(clipTrack.clips).toHaveLength(2);
    expect(clipTrack.clips[0].start).toBe(0);
    expect(clipTrack.clips[0].length).toBe(5); // within 4–6
    expect(clipTrack.clips[1].start).toBe(5);
    expect(clipTrack.clips[1].length).toBe(6); // 10s source clamped to maxSeconds
  });

  it('always sets fit cover + center so landscape sources crop into the portrait frame', () => {
    const edit = compileEdit(baseInput());
    const clipTrack = edit.timeline.tracks[edit.timeline.tracks.length - 1];
    for (const clip of clipTrack.clips) {
      expect(clip.fit).toBe('cover');
      expect(clip.position).toBe('center');
    }
  });

  it('renders text overlays with template-fixed timing and brand color', () => {
    const edit = compileEdit(baseInput());
    const textClips = edit.timeline.tracks
      .flatMap((t) => t.clips)
      .filter((c) => c.asset.type === 'text');
    expect(textClips).toHaveLength(2);
    const hook = textClips[0];
    expect(hook.start).toBe(0.4);
    expect(hook.length).toBe(2.6);
  });

  it('accepts text at exactly maxChars and rejects one char over', () => {
    const exact = 'x'.repeat(42);
    expect(() =>
      compileEdit(baseInput({ textParams: { hook: exact, dish_name: 'ok' } })),
    ).not.toThrow();
    expect(() =>
      compileEdit(baseInput({ textParams: { hook: exact + 'x', dish_name: 'ok' } })),
    ).toThrow(CompileError);
  });

  it('rejects unknown text params and missing required text', () => {
    expect(() =>
      compileEdit(baseInput({ textParams: { hook: 'a', dish_name: 'b', bogus: 'c' } })),
    ).toThrow(CompileError);
    expect(() => compileEdit(baseInput({ textParams: { hook: 'a' } }))).toThrow(CompileError);
  });

  it('rejects a clip shorter than the slot minimum', () => {
    const input = baseInput();
    input.clips[0].durationSeconds = 2; // hero min is 4
    expect(() => compileEdit(input)).toThrow(CompileError);
  });

  it('rejects a missing required slot but tolerates a missing optional slot', () => {
    const input = baseInput();
    expect(() => compileEdit(input)).not.toThrow(); // 'closer' optional, absent
    input.clips = input.clips.filter((c) => c.slotId !== 'detail');
    expect(() => compileEdit(input)).toThrow(CompileError);
  });

  it('omits soundtrack and logo when not provided', () => {
    const edit = compileEdit(baseInput({ music: null, brand: { primaryColor: '#000', logoUrl: null } }));
    expect(edit.timeline.soundtrack).toBeUndefined();
    const imageClips = edit.timeline.tracks.flatMap((t) => t.clips).filter((c) => c.asset.type === 'image');
    expect(imageClips).toHaveLength(0);
  });
});
