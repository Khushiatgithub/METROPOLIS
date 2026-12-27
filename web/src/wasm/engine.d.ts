// The compiled engine (engine.js and engine.wasm) is made by build_wasm.py.
export interface EngineModule {
  stringToNewUTF8(text: string): number;
  UTF8ToString(pointer: number): string;
  _free(pointer: number): void;
  _city_open(network: number, plan: number, seed: number, demand: number, seconds: number, adaptive: number): void;
  _city_close_roads(list: number): void;
  _city_batch(): number;
  _city_live(): void;
  _city_command(line: number): void;
  _city_frame(seconds: number): number;
}
export default function createEngine(): Promise<EngineModule>;
