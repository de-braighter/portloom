import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileResourceProfile } from '../compiler.mjs';

function appointment() {
  return {
    version: '1.0', title: 'Consultations', resources: {
      appointment: {
        path: '/api/appointments', access: 'public', fields: { subject: {type: 'string', minLength: 1}, priority: {type: 'string', enum: ['LOW', 'HIGH']} },
        state: {initial: 'BOOKED', terminal: ['FINISHED', 'CANCELLED']},
        create: { guards: ['eligible-customer'] }, read: {}, search: { filters: ['status', 'priority'] },
        flows: {
          finishAppointment: {from: ['BOOKED'], to: 'FINISHED', publish: {path: 'finish'}},
          cancelAppointment: {from: ['BOOKED'], to: 'CANCELLED', publish: {path: 'cancel'}},
          expire: {from: ['BOOKED'], to: 'CANCELLED'},
        },
        timers: {'booking-expiry': {after: 'PT24H', flow: 'expire'}},
        workspace: {path: '/appointments', access: 'public', columns: ['subject', 'status'], filters: ['status']},
      },
    },
  };
}

test('derives deterministic contracts without exposing internal flows', () => {
  const profile = appointment();
  const {openapi, ui} = compileResourceProfile(profile);
  assert.deepEqual(compileResourceProfile(profile), {openapi, ui});
  assert.equal(openapi.openapi, '3.1.0');
  assert.equal(openapi.paths['/api/appointments'].post.operationId, 'createAppointment');
  assert.deepEqual(openapi.paths['/api/appointments'].post.security, []);
  assert.equal(openapi.paths['/api/appointments/{id}'].get.operationId, 'getAppointment');
  assert.equal(openapi.paths['/api/appointments/search'].post.operationId, 'searchAppointments');
  assert.equal(openapi.paths['/api/appointments/{id}/finish'].post.operationId, 'finishAppointment');
  assert.ok(!openapi.paths['/api/appointments/{id}/expire']);
  assert.deepEqual(openapi['x-portloom'].slices.appointment.flows.finishAppointment, {
    when: {stateIn: ['BOOKED']}, outcome: {commit: 'update', toState: 'FINISHED'},
  });
  assert.deepEqual(openapi['x-portloom'].triggers.timers, [
    {id: 'booking-expiry', inStates: ['BOOKED'], after: 'PT24H', target: {flow: 'appointment.expire'}},
  ]);
  assert.deepEqual(openapi.components.schemas.AppointmentSearchFilters.properties.status.enum, ['BOOKED', 'FINISHED', 'CANCELLED']);
  assert.equal(ui.workspaces.appointment.access, 'public');
  assert.equal(ui.workspaces.appointment.createOperationId, 'createAppointment');
  assert.equal(ui.workspaces.appointment.createLabelKey, 'appointment.action.createAppointment');
  assert.equal(ui.workspaces.appointment.flowUx.finishAppointment.labelKey, 'appointment.action.finish');
});

test('rejects unsupported fields, reference mistakes and unsafe lifecycle transitions', () => {
  const unknown = appointment();
  unknown.resources.appointment.plumbing = true;
  assert.throws(() => compileResourceProfile(unknown), /plumbing/);
  const fieldCollision = appointment();
  fieldCollision.resources.appointment.fields.id = {type: 'string'};
  assert.throws(() => compileResourceProfile(fieldCollision), /reserved.*id|id.*reserved/i);
  const missingFilter = appointment();
  missingFilter.resources.appointment.search.filters.push('unknown');
  assert.throws(() => compileResourceProfile(missingFilter), /unknown/);
  const terminal = appointment();
  terminal.resources.appointment.flows.finishAppointment.from = ['CANCELLED'];
  assert.throws(() => compileResourceProfile(terminal), /terminal/);
  const missingTimer = appointment();
  missingTimer.resources.appointment.timers['booking-expiry'].flow = 'missing';
  assert.throws(() => compileResourceProfile(missingTimer), /missing/);
  const unsafeAccess = appointment();
  unsafeAccess.resources.appointment.workspace.access = 'authenticated';
  assert.throws(() => compileResourceProfile(unsafeAccess), /workspace\/access/);
});

test('supports independent resources and explicitly named operations', () => {
  const profile = appointment();
  profile.resources.room = {
    path: '/api/meeting-rooms', access: 'public', fields: {name: {type: 'string'}, floor: {type: 'integer'}},
    required: ['name'], create: {}, read: {operationId: 'lookupRoom'}, search: {filters: ['floor']},
  };
  const {openapi} = compileResourceProfile(profile);
  assert.equal(openapi.paths['/api/meeting-rooms/{id}'].get.operationId, 'lookupRoom');
  assert.equal(openapi.paths['/api/meeting-rooms/search'].post.operationId, 'searchMeetingRooms');
  assert.deepEqual(openapi.components.schemas.CreateRoomDto.required, ['name']);
  assert.deepEqual(openapi['x-portloom'].slices.room.model.include, ['id', 'name', 'floor']);
  profile.resources.room.read.operationId = 'getAppointment';
  assert.throws(() => compileResourceProfile(profile), /Duplicate operationId: getAppointment/);
});

test('resource detail action labels remove only the exact resource suffix, with explicit overrides', () => {
  const profile = appointment();
  const resource = profile.resources.appointment;
  resource.flows.cancelAppointment.publish.operationId = 'markCancelled';
  let result = compileResourceProfile(profile);
  assert.equal(result.ui.workspaces.appointment.flowUx.markCancelled.labelKey, 'appointment.action.markCancelled');
  resource.workspace.actionLabels = {finishAppointment: 'appointment.action.endConsultation'};
  result = compileResourceProfile(profile);
  assert.equal(result.ui.workspaces.appointment.flowUx.finishAppointment.labelKey, 'appointment.action.endConsultation');
  resource.workspace.actionLabels = {expire: 'appointment.action.expire'};
  assert.throws(() => compileResourceProfile(profile), /unknown published operation expire/);
});

test('rejects implicit access, nonportable fields and SQL or route collisions', () => {
  const implicit = appointment();
  delete implicit.resources.appointment.workspace;
  delete implicit.resources.appointment.access;
  assert.throws(() => compileResourceProfile(implicit), /access/);
  const invalidCases = [
    p => { p.resources.appointment.fields.subject = {type:'string',pattern:'['}; },
    p => { p.resources.appointment.fields.subject = {type:'string',format:'date-time'}; },
    p => { p.resources.appointment.fields.subject = {type:'integer',minLength:1}; },
    p => { p.resources.appointment.fields.subject = {type:'boolean',enum:['A']}; },
    p => { p.resources.appointment.fields.subject = {type:'integer',minimum:2,maximum:1}; },
    p => { p.resources.appointment.fields.subject = {type:'string',minLength:2,maxLength:1}; },
    p => { p.resources.appointment.fields.dueDate = {type:'string'}; p.resources.appointment.fields.due_date = {type:'string'}; },
    p => { p.resources.appointment.fields.Version = {type:'string'}; },
    p => { p.resources.appointment.table = 'order'; },
    p => { p.resources.appointment.workspace.path = '/api/appointments'; },
    p => { p.resources.appointment.path = '/appointments'; },
  ];
  for (const mutate of invalidCases) {
    const profile = appointment();
    mutate(profile);
    assert.throws(() => compileResourceProfile(profile));
  }
});
