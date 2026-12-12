/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Suspense, useState, useEffect, useLayoutEffect, useRef } from "react";
import { lazyWithReload as lazy } from "./utils/lazyWithReload";
import { Link, Route, Switch, useLocation, Redirect } from "wouter";
import { PUBLISHED_LEARN_ARTICLES } from "./data/learnArticles";
import AnalyticsConsentBanner from "./components/AnalyticsConsentBanner";
import ParentJourney from "./components/ParentJourney";
import { useGlobalResetListener } from "./hooks/useAppReset";
import { ErrorBoundary } from "./components/ErrorBoundary";
import SeoMetadata from "./components/SeoMetadata";

// Keep the home journey in the initial bundle; load feature-only views on demand.
const CloudflareAuthDiagnostic = lazy(() => import("./components/CloudflareAuthDiagnostic"));
const CYFSAGuideTab = lazy(() => import("./components/CYFSAGuideTab"));
const CharterRightsTab = lazy(() => import("./components/CharterRightsTab"));
const CASRightsLimitsTab = lazy(() => import("./components/CASRightsLimitsTab"));
const InvestigationTab = lazy(() => import("./components/InvestigationTab"));
const DefenseStrategiesTab = lazy(() => import("./components/DefenseStrategiesTab"));
const FamilyCourtTab = lazy(() => import("./components/FamilyCourtTab"));
const ChildDevelopmentTab = lazy(() => import("./components/ChildDevelopmentTab"));
const DocumentAnalyzerTab = lazy(() => import("./components/DocumentAnalyzerTab"));
const AnalysisExample = lazy(() => import("./components/AnalysisExample"));
const LearnIndexView = lazy(() => import("./components/LearnArticlePage").then((m) => ({ default: m.LearnIndexView })));
const LearnArticleView = lazy(() => import("./components/LearnArticlePage").then((m) => ({ default: m.LearnArticleView })));
const TemplatesTab = lazy(() => import("./components/TemplatesTab"));
const VoiceAssistantTab = lazy(() => import("./components/VoiceAssistantTab"));
const LawyerDirectoryTab = lazy(() => import("./components/LawyerDirectoryTab"));
const PublicProfileTab = lazy(() => import("./components/PublicProfileTab"));
const SignUpTab = lazy(() => import("./components/SignUpTab"));
const StatutoryBookmarkSidebar = lazy(() => import("./components/StatutoryBookmarkSidebar"));
const FloatingTTS = lazy(() => import("./components/FloatingTTS"));
const ParentChatBot = lazy(() => import("./components/ParentChatBot"));
const LegacySharedDataPrompt = lazy(() => import("./components/LegacySharedDataPrompt"));
const LegalTerminologyDrawer = lazy(() => import("./components/LegalTerminologyDrawer"));
const PricingTab = lazy(() => import("./components/PricingTab"));
// Admin-only Marketing Agent console; intentionally omitted from public navigation.
const AdminConsole = lazy(() => import("./components/admin/AdminConsole"));
const EvidenceReviewWorkspace = lazy(() => import("./components/EvidenceReviewWorkspace"));
const ProfessionalWorkspace = lazy(() => import("./components/ProfessionalWorkspace"));
const AcceptInvitation = lazy(() => import("./components/AcceptInvitation"));
const PrivacyNoticeTab = lazy(() => import("./components/PrivacyNoticeTab"));
const DataDeletionPage = lazy(() => import("./components/DataDeletionPage"));
const CaseActionWorkspace = lazy(() => import("./components/CaseActionWorkspace"));
const RequireAuth = lazy(() => import("./components/RequireAuth"));
const LegalAssistantPage = lazy(() => import("./components/LegalAssistantPage"));
const NavigatorChat = lazy(() => import("./components/navigator/NavigatorChat"));
const MigrationNotice = lazy(() => import("./components/MigrationNotice"));
import { onAuthStateChanged, User as FirebaseUser } from "firebase/auth";
import { setQueueOwnerProvider } from "./utils/caseWorkspace/durableQueue";
import { auth, signOutOfAccount } from "./utils/firebase";

// Core icons represent core section identity
import { Scale, BookOpen, Clock, Heart, Sparkles, FileSpreadsheet, Headphones, Users, ChevronRight, Menu, X, AlertCircle, Settings, Smartphone, Check, Printer, Shield, User, FolderHeart, Coins, LogOut, MessageSquare } from "lucide-react";
import { isLegalAssistantEnabled, isNavigatorAssistantEnabled, legalAssistantNavGroup } from "./utils/legalAssistantAvailability";
import LegalAssistantUnavailable from "./components/LegalAssistantUnavailable";

export default function App() {
  useGlobalResetListener();
  const [location, setLocation] = useLocation();

  useEffect(() => {
    if (typeof window !== "undefined") {
      window.scrollTo(0, 0);
    }
  }, [location]);

  const [userProfile, setUserProfile] = useState<any>(null);

  useEffect(() => {
    let cancelled = false;
    const readProfileAndTier = async () => {
      try {
        const { getUserKey } = await import("./utils/storage");
        if (cancelled) return;

        const profileKey = getUserKey("OPA_USER_PROFILE") || "OPA_USER_PROFILE";
        const savedProfile = localStorage.getItem(profileKey);
        setUserProfile(savedProfile ? JSON.parse(savedProfile) : null);

        const tierKey = getUserKey("ps_session_tier") || "ps_session_tier";
        const savedTier = localStorage.getItem(tierKey);
        if (savedTier === "Pro" || savedTier === "Premium") setCurrentTier(savedTier);
      } catch (e) {
        console.warn("Failed to load saved profile and tier:", e);
      }
    };
    // Firebase-backed, user-scoped storage is not needed to paint the public homepage. Load
    // it only after a route/account interaction or a profile update.
    if (location !== "/") void readProfileAndTier();
    window.addEventListener("opa-user-profile-updated", readProfileAndTier);
    return () => {
      cancelled = true;
      window.removeEventListener("opa-user-profile-updated", readProfileAndTier);
    };
  }, [location]);

  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(auth.currentUser);
  useEffect(() => onAuthStateChanged(auth, setFirebaseUser), []);
  // Queued documents and analysis results belong to the account that queued them (see durableQueue.ts).
  useEffect(() => { setQueueOwnerProvider(() => auth.currentUser?.uid ?? null); }, []);

  const [mobileMenuOpen, setMobileMenuOpen] = useState<boolean>(false);
  const [desktopGroup, setDesktopGroup] = useState<string | null>(null);
  const [mobileGroup, setMobileGroup] = useState<string | null>(null);
  const desktopNavRef = useRef<HTMLElement>(null);
  const desktopPanelRef = useRef<HTMLDivElement>(null);
  const mobilePanelRef = useRef<HTMLElement>(null);
  const mobileToggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setDesktopGroup(null);
    setMobileMenuOpen(false);
    setMobileGroup(null);
  }, [location]);

  useLayoutEffect(() => {
    const panel = desktopPanelRef.current;
    if (!panel) return;

    const bounds = panel.getBoundingClientRect();
    const overflow = Math.max(0, bounds.right + 8 - document.documentElement.clientWidth);
    panel.style.marginLeft = `-${overflow}px`;
    panel.style.maxHeight = `${Math.max(0, window.innerHeight - bounds.top - 8)}px`;
  }, [desktopGroup]);

  useEffect(() => {
    if (desktopGroup === null && !mobileMenuOpen) return;

    const dismissOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const group = desktopPanelRef.current?.parentElement;
      if (!group?.contains(target)) setDesktopGroup(null);
      if (!mobilePanelRef.current?.contains(target) && !mobileToggleRef.current?.contains(target)) {
        setMobileMenuOpen(false);
        setMobileGroup(null);
      }
    };
    const dismissEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (mobileMenuOpen) {
        setMobileMenuOpen(false);
        setMobileGroup(null);
        mobileToggleRef.current?.focus();
      } else if (desktopGroup !== null) {
        const buttons = desktopNavRef.current?.querySelectorAll("button[data-nav-group]");
        const trigger = Array.from(buttons ?? []).find(
          (button): button is HTMLButtonElement =>
            button instanceof HTMLButtonElement && button.dataset.navGroup === desktopGroup
        );
        setDesktopGroup(null);
        trigger?.focus();
      }
    };
    const dismissMenus = () => {
      setDesktopGroup(null);
      setMobileMenuOpen(false);
      setMobileGroup(null);
    };
    // Only a width change (rotation, breakpoint, window resize) resets the menus. Mobile browsers fire height-only
    // resizes when the address bar collapses during scrolling or the keyboard opens; those must not close the drawer.
    let lastWidth = window.innerWidth;
    const dismissOnWidthChange = () => {
      if (window.innerWidth === lastWidth) return;
      lastWidth = window.innerWidth;
      dismissMenus();
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("keydown", dismissEscape);
    window.addEventListener("resize", dismissOnWidthChange);
    window.addEventListener("popstate", dismissMenus);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("keydown", dismissEscape);
      window.removeEventListener("resize", dismissOnWidthChange);
      window.removeEventListener("popstate", dismissMenus);
    };
  }, [desktopGroup, mobileMenuOpen]);
  const [signingOut, setSigningOut] = useState(false);
  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await signOutOfAccount();
      setMobileMenuOpen(false);
      setLocation("/");
    } catch (e) {
      console.warn("Sign out failed", e);
    } finally {
      setSigningOut(false);
    }
  };
  const [terminologyOpen, setTerminologyOpen] = useState<boolean>(false);
  const [nonCriticalWidgetsReady, setNonCriticalWidgetsReady] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const win = window as any;
    if (typeof win.requestIdleCallback === "function") {
      const handle = win.requestIdleCallback(
        () => setNonCriticalWidgetsReady(true),
        { timeout: 3500 }
      );
      return () => win.cancelIdleCallback(handle);
    }
    const timeout = setTimeout(() => setNonCriticalWidgetsReady(true), 3500);
    return () => clearTimeout(timeout);
  }, []);

  const [currentTier, setCurrentTier] = useState<"Basic" | "Pro" | "Premium">("Basic");

  // Global listener to easily toggle Glossary from any custom event
  useEffect(() => {
    const handleOpenGlossary = () => {
      setTerminologyOpen(true);
    };
    window.addEventListener("open-terminology-glossary", handleOpenGlossary);
    return () => {
      window.removeEventListener("open-terminology-glossary", handleOpenGlossary);
    };
  }, []);

  // Keep existing URLs intact for bookmarks and deep links.
  const navigatorEnabled = isNavigatorAssistantEnabled();
  const legalEnabled = isLegalAssistantEnabled() || navigatorEnabled;
  const navGroups = [
    { name: "Start Here", path: "/", icon: <Heart className="w-4 h-4" />, children: [] },
    { name: "Your Rights & CAS Powers", path: "/cas-powers-rights", icon: <Scale className="w-4 h-4" />, children: [
      { name: "CAS Powers & Limits", path: "/cas-powers-rights" },
      { name: "Family Rights", path: "/rights" },
      { name: "Charter Rights", path: "/charter-rights" },
      { name: "CAS Procedure", path: "/cyfsa-procedure" },
      { name: "Investigation Process", path: "/investigation" },
    ] },
    { name: "Court Process", path: "/five-day-rule", icon: <Clock className="w-4 h-4" />, children: [
      { name: "First 5 Days", path: "/five-day-rule" },
      { name: "45-Day Plan", path: "/45-day-roadmap" },
      { name: "Defense Strategies", path: "/defense-strategies" },
      { name: "Detailed CYFSA Guide", path: "/cyfsa-guide" },
      { name: "Official Court Forms", path: "/family-court" },
    ] },
    { name: "Document Analyzer", path: "/document-analyzer", icon: <Sparkles className="w-4 h-4" />, children: [
      { name: "Document Analyzer", path: "/document-analyzer" },
      { name: "Example Analysis", path: "/analysis-example" },
    ] },
    ...legalAssistantNavGroup(legalEnabled).map(group => ({ ...group, icon: <MessageSquare className="w-4 h-4" /> })),
    { name: "My Case", path: "/case-workspace", icon: <Shield className="w-4 h-4" />, children: [
      { name: "Case Workspace", path: "/case-workspace" },
      { name: "Forms & Case Brief", path: "/templates" },
    ] },
    { name: "Resources", path: "/lawyers", icon: <BookOpen className="w-4 h-4" />, children: [
      { name: "Lawyer Directory (paused)", path: "/lawyers" },
      { name: "Membership & Pricing", path: "/pricing" },
      { name: "Privacy Policy", path: "/privacy" },
      { name: "Data Deletion", path: "/data-deletion" },
    ] },
  ];

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col justify-between font-sans selection:bg-brand-100 selection:text-brand-900" id="root-viewport">
      <SeoMetadata />
      
      {/* Top Professional Header Bar */}
      <header className="bg-white/90 backdrop-blur-md border-b border-slate-200/80 sticky top-0 z-50 no-print shadow-xs" id="app-header">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between items-center h-20">
            
            {/* Left Brand Area */}
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-2xl bg-gradient-to-br from-brand-400 via-brand-600 to-brand-800 p-[1.5px] shadow-sm">
                <div className="w-full h-full rounded-[14px] bg-white flex items-center justify-center overflow-hidden">
                  <img src="/logo.webp" alt="CYFSA Navigator logo" width="256" height="239" className="w-full h-full object-cover" />
                </div>
              </div>
              <div className="text-left">
                <div className="font-display font-black text-slate-900 leading-none text-base md:text-lg tracking-tight uppercase">
                  <span className="text-brand-600">CYFSA</span> NAVIGATOR
                </div>
                <div className="text-[9px] text-slate-500 font-semibold font-sans tracking-widest uppercase mt-1 block">
                  Know Your Rights.
                </div>
              </div>
            </div>

            {/* Middle Quick Active-Membership indicator */}
            <div className="hidden md:flex items-center gap-2.5">
              <Link href="/pricing">
                <div className="px-3 py-1.5 text-[10.5px] font-sans font-bold tracking-wider border border-amber-300/80 text-amber-900 bg-amber-50 hover:bg-amber-100/80 uppercase rounded-full flex items-center gap-1.5 shadow-2xs cursor-pointer transition-all" id="header-pricing-nav-btn">
                  <Coins className="w-3 h-3 text-amber-700" />
                  <span>Membership &amp; Pricing</span>
                </div>
              </Link>
              {userProfile ? (
                <Link href="/signup">
                  <div className="px-3 py-1.5 text-[10.5px] font-sans font-bold tracking-wider border border-slate-200 text-slate-700 bg-slate-50 hover:bg-slate-100 uppercase rounded-full flex items-center gap-1.5 shadow-xs cursor-pointer transition-all">
                    <User className="w-3 h-3 text-slate-500" />
                    {/* BUG FOUND IN AUDIT: this crashed the entire header (and therefore every
                        page, since this is app-shell code) if a saved profile existed but was
                        missing fullName for any reason - corrupted/partial localStorage data,
                        manual tampering, etc. Added a safe fallback. */}
                    <span>Passport: {(userProfile.fullName || "Parent").split(" ")[0]} 🛡️</span>
                  </div>
                </Link>
              ) : (
                <Link href="/signup">
                  <div className="px-3 py-1.5 text-[10.5px] font-sans font-bold tracking-wider border border-dashed border-slate-200 text-slate-500 hover:bg-slate-50 uppercase rounded-full flex items-center gap-1.5 shadow-xs cursor-pointer transition-all">
                    <User className="w-3 h-3 text-slate-400" />
                    <span>Sign In / Create Account</span>
                  </div>
                </Link>
              )}
              <button
                onClick={() => setTerminologyOpen(true)}
                className="px-3 py-1.5 text-[10.5px] font-sans font-bold tracking-wider border border-slate-200 text-brand-600 bg-brand-50/50 hover:bg-brand-50 uppercase rounded-full flex items-center gap-1.5 shadow-xs cursor-pointer transition-all"
                id="legal-terminology-header-btn"
              >
                <BookOpen className="w-3 h-3 text-brand-600 shrink-0" />
                <span>CYFSA Glossary</span>
              </button>
              {firebaseUser && (
                <button
                  onClick={handleSignOut}
                  disabled={signingOut}
                  title={firebaseUser.email ? `Signed in as ${firebaseUser.email}` : "Signed in"}
                  className="px-3 py-1.5 text-[10.5px] font-sans font-bold tracking-wider border border-slate-200 text-slate-700 bg-white hover:bg-slate-50 uppercase rounded-full flex items-center gap-1.5 shadow-xs cursor-pointer transition-all disabled:opacity-60"
                  id="header-sign-out-btn"
                >
                  <LogOut className="w-3 h-3 text-slate-500 shrink-0" />
                  <span>{signingOut ? "Signing out..." : "Sign Out"}</span>
                </button>
              )}
            </div>

            {/* Right Helpline Widget */}
            <div className="hidden lg:flex items-center gap-4">
              <div className="text-right">
                <span className="text-[9px] text-slate-500 block font-bold uppercase tracking-wider">Free Help Center</span>
                <a
                  href="https://www.ontario.ca/page/legal-aid-ontario"
                  target="_blank"
                  rel="noreferrer"
                  className="text-xs font-sans font-semibold text-slate-600 hover:text-brand-600 transition-colors block mt-0.5"
                >
                  Legal Aid Ontario Hotline: 1-800-668-8258
                </a>
              </div>
            </div>

            {/* Mobile Hamburger menu */}
            <div className="md:hidden flex items-center">
              <button
                ref={mobileToggleRef}
                onClick={() => { setMobileMenuOpen(!mobileMenuOpen); setMobileGroup(null); }}
                aria-controls="mobile-nav-panel"
                className="p-2 border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 transition-colors focus-visible:ring-2 focus-visible:ring-brand-600"
                aria-label={mobileMenuOpen ? "Close navigation menu" : "Open navigation menu"}
                aria-expanded={mobileMenuOpen}
              >
                {mobileMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
              </button>
            </div>

          </div>
        </div>

        {/* Mobile Navigation Drawer Dropdown */}
        <nav hidden={!mobileMenuOpen} ref={mobilePanelRef} aria-label="Mobile navigation" className="md:hidden bg-white border-t border-slate-200 py-3 px-4 space-y-1.5 shadow-md max-h-[calc(100dvh-5rem)] overflow-y-auto" id="mobile-nav-panel">
            {navGroups.map((group, index) => {
              const active = location === group.path || group.children.some(child => child.path === location);
              return group.children.length === 0 ? (
                <Link key={group.name} href={group.path} aria-current={location === group.path ? "page" : undefined} onClick={() => { setMobileMenuOpen(false); setMobileGroup(null); }} className={`flex items-center gap-3 px-3 py-2.5 rounded-xl text-xs font-semibold ${active ? "bg-brand-600 text-white" : "text-slate-700 hover:bg-slate-50 border border-slate-100"}`}>
                  {group.icon}<span>{group.name}</span>
                </Link>
              ) : (
                <div key={group.name} className="rounded-xl border border-slate-200 bg-white">
                  <button type="button" aria-controls={`mobile-nav-group-${index}`} aria-expanded={mobileGroup === group.name} onClick={() => setMobileGroup(mobileGroup === group.name ? null : group.name)} className="w-full text-left cursor-pointer px-3 py-3 text-xs font-semibold text-slate-800 focus-visible:ring-2 focus-visible:ring-brand-600">{group.name}</button>
                  <div id={`mobile-nav-group-${index}`} hidden={mobileGroup !== group.name} className="px-2 pb-2 space-y-1">
                    {group.children.map(child => (
                      <Link key={child.path} href={child.path} aria-current={location === child.path ? "page" : undefined} onClick={() => { setMobileMenuOpen(false); setMobileGroup(null); }} className={`block rounded-lg px-3 py-2 text-xs ${location === child.path ? "bg-brand-100 text-brand-900 font-bold" : "text-slate-700 hover:bg-slate-50"}`}>{child.name}</Link>
                    ))}
                  </div>
                </div>
              );
            })}

            <Link href="/signup" aria-current={location === "/signup" ? "page" : undefined} onClick={() => { setMobileMenuOpen(false); setMobileGroup(null); }} className="flex min-h-11 items-center gap-3 rounded-xl px-3 text-xs font-semibold text-slate-700 focus-visible:ring-2 focus-visible:ring-brand-600">
              <User className="w-4 h-4 shrink-0" aria-hidden="true" />
              {firebaseUser ? "My Account" : "Sign In / Create Account"}
            </Link>

            {/* Legal Glossary option */}
            <button type="button"
              onClick={() => {
                mobileToggleRef.current?.focus();
                setMobileMenuOpen(false);
                setMobileGroup(null);
                setTerminologyOpen(true);
              }}
              className="flex items-center gap-3 px-3 py-2.5 rounded-xl cursor-pointer text-xs font-semibold text-brand-700 bg-brand-50 hover:bg-brand-100 border border-brand-100"
              id="legal-glossary-mobile-menu-btn"
            >
              <BookOpen className="w-4 h-4 text-brand-600 shrink-0" />
              <span>📚 CYFSA Legal Glossary</span>
            </button>

            {firebaseUser && (
              <button
                onClick={handleSignOut}
                disabled={signingOut}
                className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl cursor-pointer text-xs font-semibold text-slate-700 bg-white hover:bg-slate-50 border border-slate-200 disabled:opacity-60"
                id="mobile-sign-out-btn"
              >
                <LogOut className="w-4 h-4 text-slate-500 shrink-0" />
                <span>{signingOut ? "Signing out..." : `Sign Out${firebaseUser.email ? ` (${firebaseUser.email})` : ""}`}</span>
              </button>
            )}
          </nav>
      </header>

      <Suspense fallback={null}>
        <MigrationNotice />
      </Suspense>
      <Suspense fallback={null}>
        <AnalyticsConsentBanner />
      </Suspense>

      {/* Main Secondary Sub-header: Navigation Rail (Desktop) */}
      <nav ref={desktopNavRef} aria-label="Main navigation" className="bg-white border-b border-slate-200/80 no-print py-1.5 hidden md:block" id="desktop-routing-rail">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex gap-2 flex-wrap py-1">
            {navGroups.map((group, index) => {
              const active = location === group.path || group.children.some(child => child.path === location);
              return group.children.length === 0 ? (
                <Link key={group.name} href={group.path} aria-current={location === group.path ? "page" : undefined} onClick={() => setDesktopGroup(null)}>
                  <div className={`px-3 py-2.5 rounded-lg text-xs font-semibold whitespace-nowrap focus-visible:ring-2 focus-visible:ring-brand-600 ${active ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-100"}`}>{group.name}</div>
                </Link>
              ) : (
                <div key={group.name} className="relative group rounded-lg">
                  <button type="button" data-nav-group={group.name} aria-controls={`desktop-nav-group-${index}`} aria-expanded={desktopGroup === group.name} onClick={() => setDesktopGroup(desktopGroup === group.name ? null : group.name)} className={`list-none cursor-pointer select-none px-3 py-2.5 rounded-lg text-xs font-semibold whitespace-nowrap focus-visible:ring-2 focus-visible:ring-brand-600 ${active ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-100"}`}>{group.name} <span aria-hidden="true">⌄</span></button>
                  <div id={`desktop-nav-group-${index}`} hidden={desktopGroup !== group.name} ref={desktopGroup === group.name ? desktopPanelRef : undefined} className="absolute top-full left-0 z-[60] mt-1 w-56 overflow-y-auto rounded-xl border border-slate-200 bg-white p-2 shadow-xl">
                    {group.children.map(child => (
                      <Link key={child.path} href={child.path} onClick={() => setDesktopGroup(null)} aria-current={location === child.path ? "page" : undefined}>
                        <div className={`rounded-lg px-3 py-2 text-xs font-semibold ${location === child.path ? "bg-brand-100 text-brand-900" : "text-slate-700 hover:bg-slate-50"}`}>{child.name}</div>
                      </Link>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </nav>

      {/* Primary Main Content Area container */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 pt-4 md:pt-6 pb-32 md:pb-6" id="main-frame-area">
        <ErrorBoundary resetKey={location}>
        <Suspense fallback={<div className="min-h-48" aria-busy="true" />}>
          <Switch>
          <Route path="/cloudflare-auth-diagnostic"><CloudflareAuthDiagnostic /></Route>
          <Route path="/"><ParentJourney page="home" /></Route>
          <Route path="/rights"><RequireAuth><ParentJourney page="rights" /></RequireAuth></Route>
          <Route path="/cas-powers-rights"><RequireAuth><CASRightsLimitsTab /></RequireAuth></Route>
          <Route path="/cyfsa-procedure"><RequireAuth><ParentJourney page="procedure" /></RequireAuth></Route>
          <Route path="/five-day-rule"><RequireAuth><ParentJourney page="five-day" /></RequireAuth></Route>
          <Route path="/45-day-roadmap"><RequireAuth><ParentJourney page="roadmap" /></RequireAuth></Route>
          <Route path="/cyfsa-guide"><RequireAuth>
            <CYFSAGuideTab />
          </RequireAuth></Route>

          <Route path="/charter-rights"><RequireAuth>
            <CharterRightsTab />
          </RequireAuth></Route>

          <Route path="/investigation"><RequireAuth>
            <InvestigationTab />
          </RequireAuth></Route>

          <Route path="/defense-strategies"><RequireAuth>
            <DefenseStrategiesTab />
          </RequireAuth></Route>

          <Route path="/pricing"><RequireAuth>
            <PricingTab currentTier={currentTier} onChangeTier={setCurrentTier} userEmail={firebaseUser?.email || userProfile?.email || ""} firebaseSignedIn={Boolean(firebaseUser?.email)} />
          </RequireAuth></Route>

          <Route path="/upgrade">
            <Redirect to="/pricing" />
          </Route>

          <Route path="/family-court"><RequireAuth>
            <FamilyCourtTab />
          </RequireAuth></Route>

          <Route path="/child-development"><RequireAuth>
            <ChildDevelopmentTab />
          </RequireAuth></Route>

          <Route path="/learn"><RequireAuth>
            <LearnIndexView />
          </RequireAuth></Route>

          {PUBLISHED_LEARN_ARTICLES.map((a) => (
            <React.Fragment key={a.slug}>
              <Route path={`/learn/${a.slug}`}>
                <RequireAuth><LearnArticleView article={a} /></RequireAuth>
              </Route>
            </React.Fragment>
          ))}

          <Route path="/analysis-example"><RequireAuth>
            <AnalysisExample />
          </RequireAuth></Route>

          <Route path="/document-analyzer">
            <RequireAuth>
              <DocumentAnalyzerTab />
            </RequireAuth>
          </Route>

          <Route path="/templates">
            <RequireAuth>
              <TemplatesTab />
            </RequireAuth>
          </Route>

          <Route path="/voice-assistant"><RequireAuth>
            <VoiceAssistantTab />
          </RequireAuth></Route>

          <Route path="/lawyers"><RequireAuth>
            <LawyerDirectoryTab />
          </RequireAuth></Route>

          <Route path="/lawyers/:id"><RequireAuth>
            <PublicProfileTab />
          </RequireAuth></Route>

          {/* Administrator console: Firebase-verified administrators only (enforced by /api/admin on the server). */}
          <Route path="/admin/payments">
            <RequireAuth><AdminConsole initialSection="payments" /></RequireAuth>
          </Route>
          <Route path="/admin/system-health">
            <RequireAuth><AdminConsole initialSection="overview" /></RequireAuth>
          </Route>
          <Route path="/admin/monitoring">
            <RequireAuth><AdminConsole initialSection="overview" /></RequireAuth>
          </Route>
          <Route path="/admin/marketing">
            <RequireAuth><AdminConsole /></RequireAuth>
          </Route>
          <Route path="/admin">
            <RequireAuth><AdminConsole /></RequireAuth>
          </Route>

          <Route path="/signup">
            <RequireAuth>
              <SignUpTab />
            </RequireAuth>
          </Route>

          <Route path="/review">
            <RequireAuth>
              <EvidenceReviewWorkspace />
            </RequireAuth>
          </Route>

          <Route path="/professional-workspace">
            <RequireAuth>
              <ProfessionalWorkspace />
            </RequireAuth>
          </Route>

          {/* Stage 10 slice 8: the token was already captured from #t= and scrubbed by main.tsx. */}
          <Route path="/accept-invitation">
            <RequireAuth>
              <AcceptInvitation />
            </RequireAuth>
          </Route>

          <Route path="/case-workspace">
            <RequireAuth>
              {legalEnabled && (
                <div className="mx-auto max-w-7xl px-4 pt-4">
                  <Link href="/legal-chat" className="inline-flex items-center gap-2 text-sm font-semibold text-brand-700 underline">
                    <MessageSquare className="w-4 h-4" aria-hidden="true" /> Ask the Legal Assistant
                  </Link>
                </div>
              )}
              <CaseActionWorkspace />
            </RequireAuth>
          </Route>

          <Route path="/legal-chat">
            <RequireAuth>{navigatorEnabled ? <NavigatorChat /> : legalEnabled ? <LegalAssistantPage /> : <LegalAssistantUnavailable />}</RequireAuth>
          </Route>

          <Route path="/privacy">
            <PrivacyNoticeTab />
          </Route>

          <Route path="/data-deletion">
            <DataDeletionPage />
          </Route>

          {/* Fallback route */}
          <Route><Redirect to="/" /></Route>

          </Switch>
        </Suspense>
        </ErrorBoundary>
      </main>

      {/* Professional Legal Footnote footer */}
      <footer className="bg-white border-t border-slate-200 pt-5 md:pt-6 pb-32 md:pb-6 mt-6 no-print" id="app-footer">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4">
          
          {/* Real-time PDF / Printexport contextual launcher block */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 p-5 bg-slate-50 border border-slate-200 rounded-2xl" id="footer-print-actions">
            <div>
              <h2 className="font-display font-bold text-slate-900 text-sm flex items-center gap-2">
                <Printer className="w-4 h-4 text-brand-600 shrink-0" />
                <span>Parent Document Export Desk</span>
              </h2>
              <p className="text-xs text-slate-500 mt-1">
                {location === "/cyfsa-guide"
                  ? "Export the active statutory guide segment, watchpoint checklists, and verified citations as a clean, professionally formatted PDF."
                  : location === "/templates"
                  ? "Save your current court workbook draft (Affidavit, Factual Chronology, Interaction Diary, or Rebuttals) as a formal PDF."
                  : location === "/document-analyzer"
                  ? "Save your current Multi-File RAG Chat consultation transcript or active Document Verification Report as a structured PDF."
                  : location === "/charter-rights"
                  ? "Export the Charter rights breakdown and emergency contacts as a formatted PDF."
                  : location === "/investigation"
                  ? "Export the investigation timeline and any watchpoints you've flagged as a formatted PDF."
                  : location === "/defense-strategies"
                  ? "Export the order-hierarchy and lawyer-discussion points as a formatted PDF."
                  : ["/rights", "/cyfsa-procedure", "/five-day-rule", "/45-day-roadmap"].includes(location)
                  ? "Export this step of the guided journey as a formatted PDF."
                  : "Save a clean, formatted educational draft copy of the active CYFSA Navigator views."}
              </p>
            </div>
            <div className="shrink-0">
              {location === "/cyfsa-guide" ? (
                <button
                  onClick={() => window.dispatchEvent(new CustomEvent("trigger-print-pdf", { detail: { type: "guide" } }))}
                  className="w-full sm:w-auto px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white font-bold text-xs rounded-xl transition shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
                  id="footer-print-guide-btn"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print Statutory Guide segment</span>
                </button>
              ) : location === "/templates" ? (
                <button
                  onClick={() => window.dispatchEvent(new CustomEvent("trigger-print-pdf", { detail: { type: "template" } }))}
                  className="w-full sm:w-auto px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white font-bold text-xs rounded-xl transition shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
                  id="footer-print-template-btn"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Save active draft workbook</span>
                </button>
              ) : location === "/document-analyzer" ? (
                <button
                  onClick={() => window.dispatchEvent(new CustomEvent("trigger-print-pdf", { detail: { type: "document-analyzer" } }))}
                  className="w-full sm:w-auto px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white font-bold text-xs rounded-xl transition shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
                  id="footer-print-analyzer-btn"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Export Chat or Analysis Report</span>
                </button>
              ) : location === "/charter-rights" ? (
                <button
                  onClick={() => window.dispatchEvent(new CustomEvent("trigger-print-pdf", { detail: { type: "charter-rights" } }))}
                  className="w-full sm:w-auto px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white font-bold text-xs rounded-xl transition shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
                  id="footer-print-charter-btn"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print Charter Rights guide</span>
                </button>
              ) : location === "/investigation" ? (
                <button
                  onClick={() => window.dispatchEvent(new CustomEvent("trigger-print-pdf", { detail: { type: "investigation" } }))}
                  className="w-full sm:w-auto px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white font-bold text-xs rounded-xl transition shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
                  id="footer-print-investigation-btn"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print investigation guide</span>
                </button>
              ) : location === "/defense-strategies" ? (
                <button
                  onClick={() => window.dispatchEvent(new CustomEvent("trigger-print-pdf", { detail: { type: "defense-strategies" } }))}
                  className="w-full sm:w-auto px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white font-bold text-xs rounded-xl transition shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
                  id="footer-print-defense-btn"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print defense strategies guide</span>
                </button>
              ) : ["/rights", "/cyfsa-procedure", "/five-day-rule", "/45-day-roadmap"].includes(location) ? (
                <button
                  onClick={() => window.dispatchEvent(new CustomEvent("trigger-print-pdf", { detail: { type: "journey" } }))}
                  className="w-full sm:w-auto px-4 py-2 bg-brand-600 hover:bg-brand-700 text-white font-bold text-xs rounded-xl transition shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
                  id="footer-print-journey-btn"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print this step as a PDF</span>
                </button>
              ) : (
                <button
                  onClick={() => window.print()}
                  className="w-full sm:w-auto px-4 py-2 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 font-bold text-xs rounded-xl transition shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
                  id="footer-print-general-btn"
                >
                  <Printer className="w-3.5 h-3.5 text-slate-500" />
                  <span>Print active view</span>
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between text-xs text-slate-500 gap-4 pt-4 border-t border-slate-100 pb-2">
            <div className="space-y-1">
              <span className="font-semibold text-slate-900 block">CYFSA Navigator · Built for parents, by a parent.</span>
              <span className="block text-slate-500">Educational information only, not legal advice. Verify current legislation, court rules and orders with qualified counsel.</span>
            </div>

            <div className="space-y-1 text-center sm:text-right font-sans text-xs">
              <span className="block text-slate-600 font-bold">Ontario child protection law · Court jurisdiction depends on the proceeding</span>
              <span className="block text-slate-500 mt-0.5">
                <a href="mailto:chris@cyfsanavigator.com" className="text-brand-600 underline hover:text-brand-800 font-sans font-semibold">Contact support</a> · <Link href="/privacy" className="text-brand-600 underline hover:text-brand-800 font-sans font-semibold">Privacy Policy</Link> · <Link href="/data-deletion" className="text-brand-600 underline hover:text-brand-800 font-sans font-semibold">Data Deletion</Link>
              </span>
            </div>
          </div>

        </div>
      </footer>

      {nonCriticalWidgetsReady && (
        <Suspense fallback={null}>
          <StatutoryBookmarkSidebar />
          <FloatingTTS />
          {/* Free educational Q&A chat ("OPA Coach") - always available, never gated by
              sign-in or payment: it's informational, not one of the paid document tools. */}
          <ParentChatBot />
          <LegacySharedDataPrompt />
        </Suspense>
      )}
      
      {/* Symmetrical Floating Glossary Access (Bottom Left) */}
      <button
        onClick={() => setTerminologyOpen(true)}
        title="Open CYFSA Legal Terminology Glossary"
        aria-label="Open CYFSA Legal Terminology Glossary"
        className="fixed bottom-6 left-6 w-14 h-14 rounded-full flex items-center justify-center shadow-2xl transition-all duration-300 select-none cursor-pointer border bg-white border-slate-200 text-brand-600 hover:bg-brand-50 hover:text-brand-700 z-[98] no-print group hover:scale-105"
        id="legal-terminology-floating-btn"
      >
        <BookOpen className="w-5 h-5 group-hover:scale-110 transition-transform" />
      </button>

      {terminologyOpen && (
        <Suspense fallback={null}>
          <LegalTerminologyDrawer
            isOpen={terminologyOpen}
            onClose={() => setTerminologyOpen(false)}
          />
        </Suspense>
      )}

    </div>
  );
}
