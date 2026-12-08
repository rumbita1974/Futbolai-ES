'use client';

// Tiny bilingual text helper for server components (e.g. app/layout.tsx):
//   <T en="Home" es="Inicio" />
import { useTranslation } from '@/hooks/useTranslation';

export default function T({ en, es }: { en: string; es: string }) {
  const { language } = useTranslation();
  return <>{language === 'es' ? es : en}</>;
}
