import { startMockServer } from "../../mock-server/index.ts";
import { contractSuite } from "./suite.ts";

contractSuite("mock server", async () => {
  const server = await startMockServer();
  return { baseUrl: server.url, adapter: server.control, close: () => server.close() };
});
