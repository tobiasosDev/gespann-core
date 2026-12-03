import { useState } from "react";

/**
 * The value of a control that works both ways: controlled (the caller passes `value` and keeps it in
 * its state) or uncontrolled (the control keeps it, starting from `defaultValue`, and a plain form
 * reads it on submit). `onChange` is called in both cases.
 */
export function useControllable<T>(value: T | undefined, defaultValue: T, onChange?: (v: T) => void): [T, (v: T) => void] {
  const [own, setOwn] = useState(defaultValue);
  const controlled = value !== undefined;
  return [
    controlled ? value : own,
    (v) => {
      if (!controlled) setOwn(v);
      onChange?.(v);
    },
  ];
}
