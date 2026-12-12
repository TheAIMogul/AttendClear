import { useEffect } from 'react'
import { Link, Navigate, Outlet, Route, Routes, useLocation } from 'react-router'
import { AppProvider, useApp } from './components/AppContext'
import { DemoBanner, Header, PhoneBar } from './components/Chrome'
import LaunchPopup from './components/LaunchPopup'
import { IconSprite, Shimmer } from './components/ui'
import { IS_DEMO } from './mode'
import Welcome from './pages/Welcome'
import Stage from './pages/Stage'
import Today from './pages/Today'
import SnapStart from './pages/SnapStart'
import SnapReview from './pages/SnapReview'
import Calls from './pages/Calls'
import People from './pages/People'
import KidProfile from './pages/KidProfile'
import FamilyDetail from './pages/FamilyDetail'
import MentorDetail from './pages/MentorDetail'
import Report from './pages/Report'
import Integrations from './pages/Integrations'
import Signup from './pages/Signup'
import EarlyAccess from './pages/EarlyAccess'
import Lab from './pages/Lab'
import SignIn from './pages/SignIn'
import AuthVerify from './pages/AuthVerify'
import AcceptInvite from './pages/AcceptInvite'
import Team from './pages/Team'
import Setup from './pages/Setup'
import Settings from './pages/Settings'
import RosterImport from './pages/RosterImport'
import PrintSheet from './pages/PrintSheet'
import ManualAttendance from './pages/ManualAttendance'
import Home from './pages/Home'
import { PrivacyPage, TermsPage } from './pages/Legal'

function Layout() {
  const { pathname } = useLocation()
  const { auth, refreshCounts } = useApp()
  useEffect(() => {
    window.scrollTo(0, 0)
    if (auth.status === 'signed_in') refreshCounts()
  }, [pathname, auth.status, refreshCounts])

  if (!IS_DEMO && auth.status === 'loading') {
    return (
      <main className="wrap" style={{ paddingTop: 48 }}>
        <section className="card white" style={{ padding: 28, maxWidth: 460, margin: '0 auto' }}>
          <Shimmer h={18} w="45%" />
          <Shimmer h={14} w="75%" style={{ marginTop: 12 }} />
        </section>
      </main>
    )
  }
  if (!IS_DEMO && auth.status === 'signed_out') {
    return <Navigate to="/signin" replace />
  }
  if (!IS_DEMO && auth.status === 'signed_in' && auth.role === 'owner' && !auth.org?.setup_completed_at && pathname === '/today') {
    return <Navigate to="/setup" replace />
  }

  return (
    <>
      {IS_DEMO && <DemoBanner />}
      <Header />
      <main className="wrap">
        <Outlet />
      </main>
      <PhoneBar />
      {IS_DEMO && <LaunchPopup />}
    </>
  )
}

function NotFound() {
  return (
    <section className="card state">
      <div className="title">Nothing here.</div>
      <div className="sub">That page doesn't exist.</div>
      <Link className="btn dark sm" to="/today">Back to Today</Link>
    </section>
  )
}

export default function App() {
  return (
    <AppProvider>
      <IconSprite />
      <Routes>
        <Route path="/" element={IS_DEMO ? <Stage /> : <Home />} />
        {IS_DEMO && <Route path="/welcome" element={<Welcome />} />}
        {IS_DEMO && <Route path="/signup" element={<Signup />} />}
        <Route path="/early-access" element={<EarlyAccess />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/terms" element={<TermsPage />} />
        {!IS_DEMO && <Route path="/signin" element={<SignIn />} />}
        {!IS_DEMO && <Route path="/auth/verify" element={<AuthVerify />} />}
        {!IS_DEMO && <Route path="/invite" element={<AcceptInvite />} />}
        <Route element={<Layout />}>
          <Route path="/today" element={<Today />} />
          {!IS_DEMO && <Route path="/setup" element={<Setup />} />}
          {!IS_DEMO && <Route path="/settings" element={<Settings />} />}
          <Route path="/snap" element={<SnapStart />} />
          <Route path="/snap/print" element={<PrintSheet />} />
          <Route path="/snap/manual" element={<ManualAttendance />} />
          <Route path="/snap/:sessionId" element={<SnapReview />} />
          <Route path="/calls" element={<Calls />} />
          <Route path="/calls/:id" element={<Calls />} />
          <Route path="/people" element={<People />} />
          <Route path="/people/import" element={<RosterImport />} />
          <Route path="/people/kids/:id" element={<KidProfile />} />
          <Route path="/people/families/:id" element={<FamilyDetail />} />
          <Route path="/people/mentors/:id" element={<MentorDetail />} />
          <Route path="/report" element={<Report />} />
          <Route path="/integrations" element={<Integrations />} />
          {!IS_DEMO && <Route path="/team" element={<Team />} />}
          {IS_DEMO && <Route path="/lab" element={<Lab />} />}
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </AppProvider>
  )
}
