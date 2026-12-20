import { createFileRoute } from "@tanstack/react-router";
import { TimerPopoutPage } from "../../client/components/kit/FloatingTimer";

// The timer's pop-out window (FreshBooks: "Pop out" on the timer): the timer alone, no navigation.
export const Route = createFileRoute("/timer")({
  staticData: { module: "timeTracking" },
  component: TimerPopoutPage,
});
