/** Broadsheet section head: "§01" in rust mono, a serif title, and a full ink rule (see .stitch/DESIGN.md). */
export function SectionHead({ n, title, aside, as: Tag = 'h2' }: { n: string; title: string; aside?: React.ReactNode; as?: 'h2' | 'h3' }) {
  return (
    <div className="flex items-end justify-between gap-4 border-b border-foreground pb-3">
      <Tag className="text-4xl sm:text-5xl">
        <span className="mr-3 align-top font-mono text-xs tracking-[0.1em] text-brand">§{n}</span>
        {title}
      </Tag>
      {aside}
    </div>
  );
}
