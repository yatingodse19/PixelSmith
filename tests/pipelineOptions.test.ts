import { describe, it, expect } from 'vitest';
import { pipelineToProcessingOptions } from '../src/ui/src/utils/pipelineOptions.js';

describe('pipelineToProcessingOptions', () => {
  it.each([true, false])('passes progressive and stripMetadata through (%s)', (value) => {
    const options = pipelineToProcessingOptions({
      pipeline: [
        { op: 'convert', format: 'jpg', quality: 85, progressive: value, stripMetadata: value },
      ],
    });
    expect(options).toEqual({ format: 'jpg', quality: 85, progressive: value, stripMetadata: value });
  });

  it('combines crop edges and maps resize', () => {
    const options = pipelineToProcessingOptions({
      pipeline: [
        { op: 'crop', edge: 'top', value: 10, mode: 'percent' },
        { op: 'crop', edge: 'left', value: 5, mode: 'percent' },
        { op: 'resize', mode: 'width', width: 800, noUpscale: true },
      ],
    });
    expect(options.crop).toEqual({ top: 10, left: 5, mode: 'percent' });
    expect(options.resize).toMatchObject({ mode: 'width', width: 800, noUpscale: true });
  });
});
