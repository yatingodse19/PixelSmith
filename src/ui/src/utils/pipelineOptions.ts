import type { Pipeline } from '../types';
import type { ProcessingOptions } from './wasmImageProcessor';

/** Convert a UI pipeline to the options the WASM processor takes. */
export function pipelineToProcessingOptions(pipeline: Pipeline): ProcessingOptions {
  const options: ProcessingOptions = {};

  for (const op of pipeline.pipeline) {
    if (op.op === 'resize') {
      options.resize = {
        mode: (op.mode as NonNullable<ProcessingOptions['resize']>['mode']) || 'none',
        width: op.width as number | undefined,
        height: op.height as number | undefined,
        noUpscale: op.noUpscale as boolean | undefined,
      };
    } else if (op.op === 'crop') {
      options.crop ??= {};
      options.crop[op.edge as 'top' | 'bottom' | 'left' | 'right'] = op.value as number;
      // Crop mode defaults to pixels if not specified
      if (op.mode) options.crop.mode = op.mode as 'pixels' | 'percent';
    } else if (op.op === 'convert') {
      options.format = op.format as ProcessingOptions['format'];
      options.quality = op.quality as number | undefined;
      options.progressive = op.progressive as boolean | undefined;
      options.stripMetadata = op.stripMetadata as boolean | undefined;
    }
  }

  return options;
}
