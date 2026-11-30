import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { Fingerprint } from "lucide-react";
import { errorMessage } from "@/api/client";
import { listPasskeys, registerPasskey, revokePasskey, supportsPasskeys, type SavedPasskey } from "@/auth/passkeys";
import { faDateTime, normalizeDigits } from "@/lib/format";
import { Button, Card, Field, Input } from "@/ui/primitives";

type Action = { kind: "add" } | { kind: "revoke"; key: SavedPasskey };

export default function PasskeySettings({ onRevoked }: { onRevoked: () => void }) {
  const keys = useQuery({ queryKey: ["my-passkeys"], queryFn: listPasskeys, retry: false });
  const [action, setAction] = useState<Action | null>(null);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!keys.data?.available) return null;

  function select(next: Action | null) {
    setAction(next);
    setName("");
    setPassword("");
    setCode("");
    setError(null);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!action || busy) return;
    setBusy(true);
    setError(null);
    const confirmation = { password, code: normalizeDigits(code.trim()) };
    try {
      if (action.kind === "revoke") {
        await revokePasskey(action.key.id, confirmation);
        onRevoked();
      } else {
        await registerPasskey(name.trim(), confirmation);
        await keys.refetch();
      }
      select(null);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="mt-4 space-y-4 p-6 sm:p-8" data-testid="passkey-settings">
      <h2 className="flex items-center gap-2 text-lg font-bold"><Fingerprint className="size-5 text-brand" />گذرکلید (Passkey)</h2>
      <p className="text-sm leading-6 text-muted">پس از رمز عبور، ورود را با دستگاه یا کلید امنیتی‌تان تأیید کنید. برای ثبت دستگاه تازه، یک کد تازه از برنامهٔ احراز هویت لازم است.</p>
      {keys.data.items.length > 0 && (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {keys.data.items.map(key => (
            <li key={key.id} className="flex flex-wrap items-center justify-between gap-2 p-3" data-testid="passkey-row">
              <div className="min-w-0 break-words">
                <p className="text-sm font-medium">{key.name}</p>
                <p className="text-xs text-muted">{key.last_used_at ? `آخرین استفاده ${faDateTime(key.last_used_at)}` : `ثبت ${faDateTime(key.created_at)}`}</p>
              </div>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => select({ kind: "revoke", key })} data-testid="passkey-remove">حذف</Button>
            </li>
          ))}
        </ul>
      )}
      {action ? (
        <form className="space-y-4" onSubmit={submit}>
          {action.kind === "add" ? (
            <Field label="نام دستگاه">
              <Input value={name} required maxLength={80} placeholder="مثلاً لپ‌تاپ شخصی" onChange={event => setName(event.target.value)} data-testid="passkey-name" />
            </Field>
          ) : <p className="text-sm text-muted">با حذف «{action.key.name}»، نشست‌های این حساب بسته می‌شوند.</p>}
          <Field label="رمز عبور فعلی"><Input type="password" className="ltr" value={password} required autoComplete="current-password" onChange={event => setPassword(event.target.value)} data-testid="passkey-password" /></Field>
          <Field label="کد شش‌رقمی تازه"><Input inputMode="numeric" className="ltr" value={code} required minLength={6} maxLength={6} autoComplete="one-time-code" onChange={event => setCode(event.target.value)} data-testid="passkey-code" /></Field>
          {error && <p role="alert" className="rounded-xl bg-danger-soft p-3 text-sm text-danger" data-testid="passkey-error">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" loading={busy} data-testid="passkey-confirm">{action.kind === "add" ? "ثبت گذرکلید" : "تأیید حذف"}</Button>
            <Button variant="ghost" type="button" disabled={busy} onClick={() => select(null)}>انصراف</Button>
          </div>
        </form>
      ) : supportsPasskeys() ? (
        <Button variant="secondary" onClick={() => select({ kind: "add" })} data-testid="passkey-add">افزودن گذرکلید</Button>
      ) : <p className="text-sm text-muted">ثبت گذرکلید به مرورگر سازگار نیاز دارد.</p>}
    </Card>
  );
}
