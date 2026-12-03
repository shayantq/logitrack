import { useEffect } from "react";
import { PublicFooter, PublicHeader } from "./chrome";
import { Hero } from "./landing/Hero";
import { CtaSection, FaqSection, HowSection, ProductSection, TrustSection } from "./landing/ProductSections";
import { InventorySection, ProblemSection } from "./landing/StorySections";
import { ScrollTrigger } from "./motion";

export default function LandingPage() {
  useEffect(() => {
    // فونت‌ها و تصاویر ارتفاع بخش‌ها را عوض می‌کنند؛ نقاط شروع/پایان انیمیشن‌ها دوباره محاسبه شوند
    document.fonts?.ready.then(() => ScrollTrigger.refresh());
    // لینک مستقیم به بخش‌های پایین صفحه از سفر اسکرولی عبور نمی‌کند.
    const target = document.getElementById(location.hash.slice(1));
    if (target) {
      const frame = requestAnimationFrame(() => target.scrollIntoView({ behavior: "instant" }));
      return () => cancelAnimationFrame(frame);
    }
  }, []);

  return (
    <div className="min-h-svh bg-bg text-text" data-testid="landing">
      <PublicHeader landing />
      <main id="public-main" tabIndex={-1}>
        <Hero />
        <ProblemSection />
        <InventorySection />
        <ProductSection />
        <HowSection />
        <TrustSection />
        <FaqSection />
        <CtaSection />
      </main>
      <PublicFooter />
    </div>
  );
}
