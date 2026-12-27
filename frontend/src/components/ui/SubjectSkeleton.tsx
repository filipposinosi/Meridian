import React from 'react';
import { Card } from './Card';
import './states.css';

interface SubjectSkeletonProps {
  /** Which real layout to stand in for: the subjects table, the dashboard list or the patient cards. */
  variant: 'table' | 'list' | 'cards';
  /** Announced to screen readers; the bars themselves are hidden from them. */
  label: string;
  count?: number;
}

const Bar: React.FC<{ w: string; h?: number }> = ({ w, h = 10 }) => (
  <span className="skeleton" style={{ width: w, height: h }} />
);
const Avatar = () => <span className="skeleton skeleton--avatar" />;
// Uneven widths, so the placeholder reads as text and not as a chart.
const ID_WIDTHS = ['62%', '48%', '70%', '54%', '66%', '44%'];

/** Placeholder rows built on the real row classes, so nothing moves when the data arrives. */
export const SubjectSkeleton: React.FC<SubjectSkeletonProps> = ({ variant, label, count = 6 }) => {
  const items = Array.from({ length: count }, (_, i) => {
    const id = ID_WIDTHS[i % ID_WIDTHS.length];
    const style = { '--row': i } as React.CSSProperties;
    if (variant === 'table') {
      return (
        <div key={i} className="lat-table__row" style={style}>
          <span /><Avatar /><Bar w={id} /><Bar w="60%" />
          <span className="lat-table__pipeline"><Bar w="72%" /></span>
          <Bar w="56%" /><span />
        </div>
      );
    }
    if (variant === 'list') {
      return (
        <div key={i} className="lat-subject-row" style={style}>
          <Avatar />
          <div className="lat-subject-row__body skeleton-lines"><Bar w={id} /><Bar w="32%" h={8} /></div>
          <Bar w="72px" />
        </div>
      );
    }
    return (
      <div key={i} style={style}>
        <Card variant="elevated"><div className="skeleton-lines"><Bar w={id} h={12} /><Bar w="36%" h={8} /></div></Card>
      </div>
    );
  });
  return (
    <div role="status" aria-label={label}>
      <div aria-hidden="true" className={`subject-skeleton ${variant === 'cards' ? 'lat-patient-grid' : ''}`}>{items}</div>
    </div>
  );
};

export default SubjectSkeleton;
