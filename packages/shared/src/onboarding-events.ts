import { z } from "zod";
import {
  OnboardingCompanySizeSchema,
  OnboardingRoleSchema,
  OnboardingUseCaseSchema,
  OnboardingWizardStepSchema,
} from "./onboarding-wizard.js";

// #5032. This is the entire client-to-instance wire format. No identifiers,
// free text, URLs, exception messages or arbitrary PostHog properties.
const surface = z.enum(["web", "desktop", "mobile"]);
export const DesktopOsSchema = z.enum(["macos", "windows", "linux"]);
const connector = {
  os: DesktopOsSchema,
  client: z.enum([
    "claude_desktop",
    "claude_code",
    "codex",
    "cursor",
    "opencode",
    "antigravity",
    "vscode",
    "windsurf",
    "other",
  ]),
  retried: z.boolean(),
};

export const OnboardingEventSchema = z
  .discriminatedUnion("event", [
    z.strictObject({
      event: z.literal("onboarding_step_viewed"),
      surface,
      stage: z.enum([
        "signup",
        "desktop_download",
        "connect_apps",
        "empty_library",
        "first_artifact",
        "first_comment",
      ]),
    }),
    z.strictObject({
      event: z.literal("onboarding_desktop_download_clicked"),
      os: z.enum(["macos_arm64", "macos_x64", "windows", "other"]),
      surface: z.enum(["web", "mobile"]),
    }),
    z.strictObject({
      event: z.literal("onboarding_connector_attempted"),
      ...connector,
    }),
    z.strictObject({
      event: z.literal("onboarding_connector_succeeded"),
      ...connector,
    }),
    z.strictObject({
      event: z.literal("onboarding_connector_failed"),
      ...connector,
      failure_stage: z
        .enum([
          "config_write",
          "mcp_timeout",
          "mcp_error",
          "memory_timeout",
          "memory_error",
          "bus_register",
          "restart_required",
          "other",
        ])
        .optional(),
    }),
    z.strictObject({
      event: z.literal("onboarding_demo_interacted"),
      demo: z.enum(["calculator", "example_preview"]),
      surface,
    }),
    z.strictObject({
      event: z.literal("onboarding_prompt_copied"),
      source: z.enum(["calculator", "starter_card", "connections", "memory"]),
      surface,
    }),
    z.strictObject({ event: z.literal("onboarding_example_saved"), surface }),
    z.strictObject({
      event: z.literal("onboarding_first_comment_nudge_clicked"),
      surface,
    }),
    // #6109: 5-screen onboarding wizard fixed-enum funnel telemetry (zero PII).
    z.strictObject({
      event: z.literal("onboarding_wizard_step_viewed"),
      surface,
      step: OnboardingWizardStepSchema,
    }),
    z.strictObject({
      event: z.literal("onboarding_wizard_step_completed"),
      surface,
      step: OnboardingWizardStepSchema,
      role: OnboardingRoleSchema.optional(),
      use_case: OnboardingUseCaseSchema.optional(),
      company_size: OnboardingCompanySizeSchema.optional(),
      bg_memory_opt_in: z.boolean().optional(),
    }),
    z.strictObject({
      event: z.literal("onboarding_wizard_step_skipped"),
      surface,
      step: OnboardingWizardStepSchema,
    }),
    z.strictObject({
      event: z.literal("onboarding_wizard_dismissed"),
      surface,
      step: OnboardingWizardStepSchema,
    }),
    z.strictObject({
      event: z.literal("onboarding_wizard_starter_published"),
      surface,
      role: OnboardingRoleSchema,
      bg_memory_opt_in: z.boolean().optional(),
    }),
    z.strictObject({
      event: z.literal("onboarding_wizard_completed"),
      surface,
      bg_memory_opt_in: z.boolean().optional(),
    }),
  ])
  .brand<"OnboardingEvent">();

// Clients construct inputs. The server sender only accepts a parsed result,
// so passing a structurally compatible object with extra fields doesn't typecheck.
export type OnboardingEvent = z.input<typeof OnboardingEventSchema>;
export type ParsedOnboardingEvent = z.output<typeof OnboardingEventSchema>;
export type OnboardingStep = Extract<
  OnboardingEvent,
  { event: "onboarding_step_viewed" }
>["stage"];
export type ConnectorFailureStage = NonNullable<
  Extract<
    OnboardingEvent,
    { event: "onboarding_connector_failed" }
  >["failure_stage"]
>;
