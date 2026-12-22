export function build(options: {
  dev: boolean;
  url?: string;
  out?: string;
  only?: Array<"server" | "guard" | "mock-server">;
}): Promise<void>;
