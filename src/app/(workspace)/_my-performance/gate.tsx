import { io } from "next/cache";
import { currentWorkspace } from "../membership";
import { MyPerformanceDashboard } from "./dashboard";

export async function MyPerformanceGate() {
  await io();
  const { id } = await currentWorkspace();
  return (
    <MyPerformanceDashboard
      key={id}
      workspace={id}
      today={new Date().toISOString().slice(0, 10)}
    />
  );
}
