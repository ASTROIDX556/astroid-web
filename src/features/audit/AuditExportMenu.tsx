'use client';

import { LogExportMenu } from './LogExportMenu';
import { planAuditExport } from './export-utils';
import type { AuditEvent } from './types';

interface AuditExportMenuProps {
  events: AuditEvent[];
  className?: string;
}

export function AuditExportMenu({ events, className }: AuditExportMenuProps) {
  return (
    <LogExportMenu
      count={events.length}
      noun="event"
      aria-label="Export audit logs"
      className={className}
      createPlan={(format) => planAuditExport(events, format)}
    />
  );
}
