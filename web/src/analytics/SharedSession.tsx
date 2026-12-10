import { useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { api, setShareToken } from '../lib/api.ts';
import { FullPageSpinner } from '../ui/index.tsx';
import { Empty } from './components.tsx';
import { SessionDetailView } from './SessionDetail.tsx';

/** /share/<token>: one session, view only, for anyone who has the link. */
export default function SharedSession() {
  const { token = '' } = useParams();
  const [state, setState] = useState<{ sessionId?: string; error?: boolean }>({});
  useEffect(() => {
    setShareToken(token);
    let alive = true;
    api.get<{ sessionId: string }>(`/api/share/${encodeURIComponent(token)}`).then(
      (r) => alive && setState({ sessionId: r.sessionId }),
      () => alive && setState({ error: true }),
    );
    return () => {
      alive = false;
      setShareToken('');
    };
  }, [token]);
  if (state.error)
    return (
      <div className="mx-auto max-w-[1200px] px-10 py-10">
        <Empty title="This link is no longer available">Ask the person who sent it for a new one.</Empty>
      </div>
    );
  if (!state.sessionId) return <FullPageSpinner />;
  return <SessionDetailView sessionId={state.sessionId} />;
}
