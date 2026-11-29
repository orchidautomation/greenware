import { userInfo } from "node:os";
import { clayxTestData, type TestDataRequest } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { acquireLease, newRunId, PlayBusyError } from "./lease.ts";
import { loadPlay, type PlayRef } from "./play.ts";

export function manageTestData(factory: Factory, play: PlayRef, request: TestDataRequest) {
  loadPlay(factory, play);
  const lease = acquireLease(factory, play, newRunId());
  if ("busy" in lease) throw new PlayBusyError(play, lease.busy);
  try {
    return clayxTestData({ factory, play, client: loadClient(factory, play.client), stage: "human", mode: factory.config.clay }, request, userInfo().username);
  } finally {
    lease.release();
  }
}
