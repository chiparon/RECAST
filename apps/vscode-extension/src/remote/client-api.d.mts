export interface Job { id: string; name: string; stage: string; message: string; status: string; createdAt: string }
export function serverUrl(value: string): string;
export class RemoteProjects {
  constructor(base: string, token: string);
  health(): Promise<void>;
  submit(source: string, name: string, requirement: string, signal?: AbortSignal): Promise<Job>;
  list(): Promise<Job[]>;
  get(id: string): Promise<Job>;
  report(id: string): Promise<string>;
  cancel(id: string): Promise<void>;
  download(id: string, parent: string): Promise<string>;
}
