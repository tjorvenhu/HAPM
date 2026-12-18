'use client';

import { FlaskConical } from 'lucide-react';
import { useT } from '@/lib/i18n/react';

/**
 * CrowdSec ist experimentell: überall, wo man es einschaltet, steht das dabei.
 * Was das heißt, steht im Tooltip, nicht als Text daneben.
 */
export default function ExperimentalBadge() {
  const { t } = useT();
  return (
    <span
      className="badge-status badge-warning"
      data-tooltip={t('Noch nicht ausgereift. Echte Benutzer können fälschlich gesperrt werden.')}
    >
      <FlaskConical size={12} />
      {t('Experimentell')}
    </span>
  );
}
