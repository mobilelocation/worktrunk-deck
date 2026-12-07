import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useId, useState } from "react";
import type { EditorCatalog, EditorId, EditorSelection } from "@/lib/types";
import { Label } from "@/components/ui/label";

export function invalidEditorPath(value: EditorSelection | undefined): boolean {
  return value?.kind === "custom" && !/^(?:\/|[a-zA-Z]:[\\/]|\\\\)/.test(value.path);
}

export function EditorPicker({ label, catalog, value, onChange, inherit = false, disabled = false }: {
  label: string;
  inherit?: boolean;
  disabled?: boolean;
  catalog: EditorCatalog | null;
  value: EditorSelection | undefined;
  onChange: (value: EditorSelection | undefined) => void;
}) {
  const id = useId();
  const [browseError, setBrowseError] = useState<string | null>(null);
  const resolved = catalog?.editors.find((editor) => editor.id === catalog.autoEditorId);
  return <div className="space-y-1.5">
    <Label htmlFor={id}>{label}</Label>
    <select id={id} className="border-input bg-background h-8 w-full rounded-md border px-2 text-[12px]" disabled={disabled || catalog === null}
      value={value?.kind === "custom" ? "custom" : value?.kind === "builtin" ? value.id : !value && inherit ? "inherit" : "auto"}
      onChange={(event) => onChange(event.target.value === "custom" ? { kind: "custom", path: "" } : event.target.value === "inherit" ? undefined : event.target.value === "auto" ? { kind: "auto" } : { kind: "builtin", id: event.target.value as EditorId })}>
      {inherit && <option value="inherit">Use default</option>}
      <option value="auto">Auto{resolved ? ` — ${resolved.label}` : ""}</option>
      {catalog?.editors.filter((editor) => editor.available).map((editor) => <option key={editor.id} value={editor.id}>{editor.label}</option>)}
      {value?.kind === "builtin" && !catalog?.editors.some((editor) => editor.id === value.id && editor.available) && (
        <option value={value.id} disabled>{catalog?.editors.find((editor) => editor.id === value.id)?.label ?? value.id} — unavailable</option>
      )}
      <option value="custom">Custom path…</option>
    </select>
    {value?.kind === "custom" && <div className="space-y-1.5">
      <div className="flex gap-2">
        <Input aria-label={`${label} path`} disabled={disabled} value={value.path} placeholder="Absolute executable or .app path"
          onChange={(event) => onChange({ kind: "custom", path: event.target.value })} />
        <Button variant="outline" size="sm" disabled={disabled} aria-label={`Browse for ${label} path`} onClick={async () => {
          setBrowseError(null);
          try {
            const path = await openDialog({ directory: false, multiple: false });
            if (typeof path === "string") onChange({ kind: "custom", path });
          } catch (error) {
            setBrowseError(error instanceof Error ? error.message : String(error));
          }
        }}>Browse</Button>
      </div>
      {browseError && <p role="alert" className="text-destructive text-[11px]">{browseError}</p>}
      {invalidEditorPath(value) && <p role="alert" className="text-destructive text-[11px]">Enter an absolute executable or .app path.</p>}
      <p className="text-muted-foreground text-[11px]">Use an absolute executable or macOS .app path, not a command with arguments. Availability is checked when opened.</p>
    </div>}
  </div>;
}
