export interface Pipeline {
  name?: string;
  pipeline: PipelineOperation[];
  output?: {
    dir?: string;
    pattern?: string;
  };
}

export interface PipelineOperation {
  op: 'resize' | 'crop' | 'convert' | 'metadata';
  [key: string]: unknown;
}

export interface Preset {
  name: string;
  pipeline: Pipeline;
}
