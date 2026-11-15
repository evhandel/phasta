#!/usr/bin/env python3
"""Real-recording sector acceptance in an explicitly isolated library.

Run from the project root after copying a QA library (never the working library).
Creates layouts/bindings/exclusions in that copy and reanalyses one recording.
"""
import argparse
import json
from pathlib import Path
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app_core.analysis_service import AnalysisService
from app_core.jobs import Cancellation
from app_core.library import Library
from app_core.paths import Paths, BUNDLE_ID


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def verify(result):
    require(result['status'] == 'ready', str(result))
    for lap in result['laps']:
        if lap['eligible']:
            require(sum(lap['sector_ms']) == lap['duration_ms'], 'Sector sum differs from official lap')
    summary = result['summary']
    if summary['active_count']:
        require(summary['theoretical_best_ms'] <= summary['best_lap_ms'], 'Theoretical slower than cohort best')
        require(all(source['lap_ids'] for source in summary['sources']), 'Missing minimum provenance')
        require(all(set(source['lap_ids']) <= set(summary['active_lap_ids']) for source in summary['sources']),
                'Minimum source outside active cohort')
    else:
        require(summary['theoretical_best_ms'] is None, 'Empty cohort has a numerical theoretical best')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-dir', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    data_dir = args.data_dir.resolve()
    require(data_dir != (Path.home() / 'Library/Application Support' / BUNDLE_ID).resolve(),
            'Refusing to change the working library')
    require((data_dir / 'library.sqlite').is_file(), 'Copy an existing QA library first')
    library = Library(Paths(data_dir))
    report = {'recordings': []}
    try:
        sessions = library.sessions()
        require(sessions, 'No QA sessions')
        for session in sessions:
            sid = session['id']
            started = time.monotonic()
            draft = library.sector_reference(sid)
            configuration = library.create_track_configuration({
                'track_name': 'QA sectors ' + session['source_name'], 'name': 'Recorded layout',
                'direction': 'as_recorded', 'session_id': sid,
                **{key: draft[key] for key in ('reference', 'gates', 'sector_names')}})
            result = library.session_sectors(sid, calculate=True)
            verify(result)
            require(result['summary']['active_count'] > 0, 'Reference lap was not accepted')
            report['recordings'].append({'source': session['source_name'], 'session_id': sid,
                'configuration_id': configuration['configuration']['id'],
                'full_count': result['summary']['full_count'],
                'eligible_count': result['summary']['eligible_count'],
                'theoretical_best_ms': result['summary']['theoretical_best_ms'],
                'best_lap_ms': result['summary']['best_lap_ms'],
                'seconds': round(time.monotonic() - started, 3)})
            print(session['source_name'], result['summary']['active_count'], '/', result['summary']['full_count'], flush=True)
        sample = report['recordings'][0]
        sid, cid = sample['session_id'], sample['configuration_id']
        before = library.session_sectors(sid, calculate=True)
        exclude = before['summary']['active_lap_ids'][0]
        excluded = library.update_session_sectors(sid, {'excluded_lap_ids': [exclude]})
        verify(excluded)
        require(exclude not in excluded['summary']['active_lap_ids'], 'Exclusion did not apply')
        old_version = before['version']['id']
        config = library.track_configuration(cid)
        gates = [dict(gate) for gate in config['version']['gates']]
        gates[0]['position_m'] += 5
        changed = library.save_sector_version(cid, {'gates': gates,
            'sector_names': config['version']['sector_names'], 'base_version_id': old_version})
        fresh = library.session_sectors(sid, calculate=True)
        verify(fresh)
        require(fresh['version']['id'] == changed['version']['id'] != old_version, 'Version change ignored')
        require(fresh['excluded_lap_ids'] == [exclude], 'Version edit discarded manual exclusions')
        library.close()
        library = Library(Paths(data_dir))
        restarted = library.session_sectors(sid, calculate=True)
        verify(restarted)
        require(restarted == fresh, 'Restart changed sector results')
        previous_preparation = library.row(sid)['derived']
        AnalysisService(library).reanalyze(sid, None, Cancellation(), lambda *args, **kwargs: None)
        require(library.row(sid)['derived'] != previous_preparation, 'Analysis did not create a new generation')
        reanalyzed = library.session_sectors(sid, calculate=True)
        verify(reanalyzed)
        require(reanalyzed['excluded_lap_ids'] == [exclude], 'Reanalysis discarded manual exclusions')
        require(reanalyzed['version']['id'] == fresh['version']['id'], 'Reanalysis changed layout')
        require(reanalyzed['laps'] == fresh['laps'], 'Reanalysis changed raw sector calculation')
        report.update(ok=True, restart=True, reanalysis=True, exclusions=True, version_change=True,
                      sector_sums=True, minimum_provenance=True, recording_count=len(report['recordings']),
                      source='raw GPS from isolated local library')
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    finally:
        library.close()


if __name__ == '__main__':
    main()
