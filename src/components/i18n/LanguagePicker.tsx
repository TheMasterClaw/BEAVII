'use client';

import { Languages, Loader2 } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { LANGUAGES, LANGUAGE_BY_CODE } from '@/lib/i18n/languages';
import { cn } from '@/lib/utils';
import { useLanguage } from './LanguageProvider';

export function LanguagePicker({ className }: { className?: string }) {
  const { language, setLanguage, translating } = useLanguage();
  if (!language) return null;
  const current = LANGUAGE_BY_CODE.get(language);

  return (
    <Select value={language} onValueChange={setLanguage}>
      <SelectTrigger
        aria-label="Language"
        title="Language"
        translate="no"
        className={cn(
          'notranslate h-9 w-auto gap-1.5 border-0 bg-transparent px-2 text-muted-foreground shadow-none hover:text-foreground focus:ring-1 [&>svg:last-child]:hidden',
          className
        )}
      >
        {translating ? <Loader2 className="h-[18px] w-[18px] animate-spin" /> : <Languages className="h-[18px] w-[18px]" />}
        <span className="hidden font-mono text-[11px] uppercase tracking-[0.08em] sm:inline">{current?.code ?? 'en'}</span>
      </SelectTrigger>
      <SelectContent translate="no" className="notranslate max-h-80" align="end">
        {LANGUAGES.map((l) => (
          <SelectItem key={l.code} value={l.code} lang={l.code} dir={l.rtl ? 'rtl' : 'ltr'}>
            {l.native}
            {l.native !== l.name && <span className="ml-2 text-xs text-muted-foreground">{l.name}</span>}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
