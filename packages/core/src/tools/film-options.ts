import {z} from 'zod';
import type {ToolBinding} from './types';

const number = z.number().finite();
const options = z.object({
  stills: z.array(number.nonnegative()).min(1).max(8).optional(),
  strip: z.object({
            from: number.nonnegative(),
            to: number.nonnegative(),
            step: number.positive().optional(),
            cols: z.number().int().min(1).max(24).optional()
          }).optional(),
  crop: z.tuple([z.int().nonnegative(), z.int().nonnegative(), z.int().positive(), z.int().positive()]).optional(),
  workers: z.int().min(1).max(32).optional(),
  cache: z.boolean().optional(),
  voice: z.string().min(1).optional(),
  sfx: z.union([
          z.string().min(1), z.array(z.object({
            at: number.nonnegative(),
            type: z.enum(['whoosh', 'impact', 'sub-drop', 'riser', 'click', 'shimmer', 'boom', 'footstep']),
            gain: number.nonnegative().optional(),
            duration: number.positive().optional(),
            pitch: number.positive().optional(),
            pan: number.min(-1).max(1).optional()
          }))
        ]).optional(),
});
export type FilmOptions = z.infer<typeof options>;
export function filmOptions(raw: unknown): FilmOptions {
  return options.parse(raw);
}
export function withFilmOptions(binding: ToolBinding): ToolBinding {
  if (binding.spec.name !== 'film') return binding;
  const {parameters} = binding.spec;
  return {
    ...binding,
    spec: {
      ...binding.spec,
      description: binding.spec.description +
          ' Inspect native PNG stills or an action strip with optional pixel crop. MP4 supports workers, cache, Foley cues and ducked narration.',
      parameters: {
        ...parameters,
        properties: {...(parameters.properties as object), ...z.toJSONSchema(options, {target: 'draft-7'}).properties}
      }
    },
    normalize: a => ({...(binding.normalize(a) as object), ...filmOptions(a)})
  };
}

export function stripTimes(strip: NonNullable<FilmOptions['strip']>, seconds: number) {
  const {from, to, step = .1} = strip;
  if (to < from || to > seconds) throw new Error('strip must lie within the timeline with from <= to.');
  const count = Math.ceil((to - from) / step - 1e-9) + 1;
  if (count > 24) throw new Error('strip exceeds 24 frames; increase step or shorten the interval.');
  return Array.from({length: count}, (_, i) => i === count - 1 ? to : from + i * step);
}
