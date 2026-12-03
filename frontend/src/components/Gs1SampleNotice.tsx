import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { api, errorMessage, unwrap } from "@/api/client";
import type { Me } from "@/auth/AuthContext";
import { Modal } from "@/ui/overlays";
import { Button } from "@/ui/primitives";

export function Gs1SampleNotice({ prefix, organization }: { prefix: string; organization?: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const acknowledge = useMutation({
    mutationFn: () => unwrap(api.POST("/users/me/gs1-sample/acknowledge")),
    onSuccess: async () => {
      await queryClient.cancelQueries({ queryKey: ["me"], exact: true });
      queryClient.setQueryData<Me>(["me"], old => old?.gs1_sample_notice === prefix
        ? { ...old, gs1_sample_notice: null } : old);
      navigate("/app/labels?kind=package", { replace: true });
    },
  });

  return (
    <Modal open testId="gs1-sample-notice" title="کد آزمایشی GS1 سازمان آماده است"
      description={organization ? `پسینه این کد را به سازمان «${organization}» اختصاص داده است.`
        : "پسینه این کد را به سازمان شما اختصاص داده است."}
      footer={<Button onClick={() => acknowledge.mutate()} loading={acknowledge.isPending}
        data-testid="gs1-notice-confirm">مشاهدهٔ کد سازمان</Button>}>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-2 p-4">
        <span className="text-sm font-semibold">کد آزمایشی سازمان</span>
        <bdi dir="ltr" className="font-mono font-semibold" data-testid="gs1-notice-prefix">{prefix}</bdi>
      </div>
      <p className="mt-4 text-sm leading-7 text-text-2">
        پسینه در حالت آزمایشی با این کد برای هر بسته یک شناسهٔ SSCC می‌سازد تا چاپ و اسکن برچسب را امتحان کنید.
        برای ارسال واقعی، پیش‌شمارهٔ رسمی GS1 سازمان را در صفحهٔ برچسب‌ها ثبت کنید.
      </p>
      {acknowledge.error && <p className="mt-3 text-sm text-danger" role="alert">{errorMessage(acknowledge.error)}</p>}
    </Modal>
  );
}
