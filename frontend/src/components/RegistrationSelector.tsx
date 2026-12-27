import React, { useEffect, useState, useCallback } from 'react';
import { Icon } from '@iconify/react/offline';
import axios from 'axios';
import { useTranslation } from '../locales/useTranslation';
import { Button } from './ui/Button';
import { ErrorState } from './ui/ErrorState';
import { API_BASE as API } from '../lib/apiBase';

interface TreeNode { name: string; path: string; type: 'dir' | 'file'; children?: TreeNode[]; space?: string }
interface Props {
  subject: string;
  value: string[]; // selected file paths
  onChange: (paths: string[]) => void;
}

const RegistrationSelector: React.FC<Props> = ({ subject, value, onChange }) => {
  const { t } = useTranslation();
  const [tree, setTree] = useState<TreeNode | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set(['']));
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  const fetchTree = useCallback(async (isStale: () => boolean = () => false)=> {
    if(!subject) return;
    setLoading(true);
    setError(false);
    try {
      const resp = await axios.get(`${API}/subjects/${subject}/nifti-tree`);
      if (isStale()) return;
      setTree(resp.data);
    } catch (e) { if (!isStale()) setError(true); }
    finally { if (!isStale()) setLoading(false); }
  }, [subject]);

  useEffect(()=> {
    let cancelled = false;
    fetchTree(() => cancelled);
    return () => { cancelled = true; };
  }, [fetchTree]);

  const toggleExpand = (p: string) => {
    setExpanded(prev => { const next = new Set(prev); if(next.has(p)) next.delete(p); else next.add(p); return next; });
  };

  const isMatch = (name: string) => !search.trim() || name.toLowerCase().includes(search.toLowerCase());

  const filterNode = (node: TreeNode): TreeNode | null => {
    if (node.type === 'file') return isMatch(node.name) ? node : null;
    const kids = (node.children || []).map(filterNode).filter(Boolean) as TreeNode[];
    if (kids.length) return { ...node, children: kids };
    return isMatch(node.name) ? { ...node, children: [] } : null;
  };

  const filtered = tree ? filterNode(tree) : null;

  const toggleFile = (p: string) => {
    const set = new Set(value);
    if (set.has(p)) set.delete(p); else set.add(p);
    onChange(Array.from(set));
  };

  const renderTree = (node: TreeNode): JSX.Element => {
    const p = node.path || '';
    const isDir = node.type === 'dir';
    const open = expanded.has(p) || !!search;
    return (
      <div key={p} className="tree-node">
        {isDir && (
          <button type="button" className="tree-dir" aria-expanded={open} onClick={()=> toggleExpand(p)} style={{ width: '100%', textAlign: 'left', background: 'none', border: 0, color: 'inherit', font: 'inherit', padding: 0 }}>
            <span><Icon icon={open ? 'solar:folder-open-bold-duotone' : 'solar:folder-bold-duotone'} width={16} style={{ verticalAlign: 'middle', marginRight: '0.3rem' }} />{node.name || subject}</span>
          </button>
        )}
        {!isDir && (
          <button type="button" aria-pressed={value.includes(p)} className={`tree-file viz-file-row ${value.includes(p) ? 'active' : ''}`} onClick={()=> toggleFile(p)} style={{ width: '100%', textAlign: 'left', font: 'inherit', color: 'inherit' }}>
            <div className="viz-file-name" title={p}>
              {node.name}
              {node.space && <span className={`space-tag space-${node.space}`} style={{ marginLeft: '6px', fontSize: '10px', opacity: 0.7 }}>{node.space}</span>}
            </div>
            {value.includes(p) && <Icon icon="solar:check-circle-bold" width={14} style={{ color: 'var(--primary)' }} />}
          </button>
        )}
        {isDir && open && node.children && node.children.length>0 && (
          <div className="tree-children">
            {node.children.map(ch => renderTree(ch))}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="registration-selector">
      <div className='reg-header-row' style={{ display: 'flex', gap: '0.5rem', marginBottom: '0.5rem' }}>
        <input
          placeholder={t('common.searchPlaceholder')}
          value={search}
          onChange={e=> setSearch(e.target.value)}
          className="viz-tract-search"
          style={{ margin: 0, flex: 1 }}
        />
        <Button variant="secondary" size="sm" onClick={() => fetchTree()} disabled={loading} aria-label={t('common.refresh')} title={t('common.refresh')}>
          {loading ? <Icon icon="solar:loader-bold" className="spin" width={16} /> : <Icon icon="solar:refresh-bold" width={16} />}
        </Button>
      </div>
      <div className="reg-tree" style={{ maxHeight: '250px', overflowY: 'auto' }}>
        {error ? (
          <ErrorState message={t('common.treeLoadFailed')} action={<Button variant="secondary" size="sm" onClick={() => fetchTree()} loading={loading}>{t('common.retryAction')}</Button>} />
        ) : filtered ? renderTree(filtered) : <div className="dim no-reg-files" style={{ textAlign: 'center', padding: '1rem', fontSize: '0.75rem' }}>{t('common.noFiles')}</div>}
      </div>
      {value.length > 0 && (
        <div className="reg-selected-count" style={{ marginTop: '0.5rem', fontSize: '0.7rem', opacity: 0.8, textAlign: 'right' }}>
          {t('common.filesSelected', { count: value.length })}
        </div>
      )}
    </div>
  );
};

export default RegistrationSelector;
