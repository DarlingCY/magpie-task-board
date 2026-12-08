import packageJson from "../../package.json";

export const VERSION = packageJson.version;

export { startBoardServer } from "../server/app.ts";
export type {
  BoardServer,
  BoardServerOptions,
} from "../server/app.ts";
