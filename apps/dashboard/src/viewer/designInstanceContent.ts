import type { DesignAppearance, DesignComponentOp } from "@oa/shared";

export type InstanceContentKey =
  | "label"
  | "fill"
  | "radius"
  | "fontSize"
  | "color";

export type InstanceContentDraft = Partial<Record<InstanceContentKey, string>>;

export function instanceContentOverride(
  values: InstanceContentDraft,
  label: string,
  appearance?: DesignAppearance,
): Extract<DesignComponentOp, { kind: "setOverride" }>["values"] | undefined {
  const look = {
    ...(values.fill !== undefined &&
      values.fill !== (appearance?.fill ?? "") && { fill: values.fill }),
    ...(values.color !== undefined &&
      values.color !== (appearance?.color ?? "") && { color: values.color }),
    ...(values.radius !== undefined &&
      values.radius !== String(appearance?.radius ?? "") && {
        radius: Number(values.radius),
      }),
    ...(values.fontSize !== undefined &&
      values.fontSize !== String(appearance?.fontSize ?? "") && {
        fontSize: Number(values.fontSize),
      }),
  };
  const content = {
    ...(values.label !== undefined &&
      values.label.trim() !== label && { label: values.label.trim() }),
    ...(Object.keys(look).length && { appearance: look }),
  };
  return Object.keys(content).length ? content : undefined;
}
