import { lazy, Suspense } from 'react';
import { Route, Routes } from 'react-router';
import { FullPageSpinner } from './ui/index.tsx';

// Area owners: participant/ (participant runtime), researcher/ (dashboard), analytics/ (results),
// moderator/ (console for human-moderated sessions, /m/<token>).
const ParticipantApp = lazy(() => import('./participant/ParticipantApp.tsx'));
const SharedSession = lazy(() => import('./analytics/SharedSession.tsx'));
const ModeratorApp = lazy(() => import('./moderator/ModeratorApp.tsx'));
const ResearcherRoutes = lazy(() => import('./researcher/ResearcherRoutes.tsx'));

export function App() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <Routes>
        <Route path="/s/:token/*" element={<ParticipantApp />} />
        <Route path="/share/:token" element={<SharedSession />} />
        <Route path="/m/:token/*" element={<ModeratorApp />} />
        <Route path="/*" element={<ResearcherRoutes />} />
      </Routes>
    </Suspense>
  );
}
