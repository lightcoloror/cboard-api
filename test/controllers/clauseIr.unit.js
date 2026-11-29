'use strict';

const chai = require('chai');
const {
  CLAUSE_IR_VERSION,
  getClauseVisualFingerprint,
  parseLocalClauseIr,
  shouldRenderSpatialGrammar,
  validateClauseIr
} = require('../../api/helpers/clauseIr');

const expect = chai.expect;

describe('Clause IR invariant conservation (hard counterexamples)', function() {
  it('binds scoped negation only to c1 in 「现在别吃药，饭后再吃」 and inherits c2 action/object', function() {
    const src = '现在别吃药，饭后再吃';
    const ir = parseLocalClauseIr(src);

    expect(ir.version).to.equal(CLAUSE_IR_VERSION);
    expect(ir.clauses).to.have.length(2);
    expect(ir.clauses[0].polarity).to.equal('negated');
    expect(ir.clauses[0].negationScope).to.equal('clause');
    expect(ir.clauses[0].temporal.text).to.equal('现在');
    expect(ir.clauses[0].action.lemma).to.equal('吃药');

    expect(ir.clauses[1].polarity).to.equal('affirmed');
    expect(ir.clauses[1].temporal.text).to.equal('饭后');
    expect(ir.clauses[1].modifiers).to.include('饭后');
    expect(ir.clauses[1].action.lemma).to.equal('吃药');
    expect(ir.clauses[1].action.inheritedFrom).to.equal('c1.action');

    expect(validateClauseIr(src, ir)).to.deep.equal({ ok: true, errors: [] });
    expect(shouldRenderSpatialGrammar(ir)).to.equal(true);
  });

  it('preserves 「空腹」 critical modifier in 「明天早上空腹抽血」 and rejects dropped modifier', function() {
    const src = '明天早上空腹抽血';
    const ir = parseLocalClauseIr(src);

    expect(ir.clauses).to.have.length(1);
    expect(ir.clauses[0].modifiers).to.include('空腹');
    expect(validateClauseIr(src, ir)).to.deep.equal({ ok: true, errors: [] });

    const broken = JSON.parse(JSON.stringify(ir));
    broken.clauses[0].modifiers = [];
    broken.clauses[0].action.lemma = '抽血';
    broken.clauses[0].action.visualQuery = '抽血';
    const check = validateClauseIr(src, broken);
    expect(check.ok).to.equal(false);
    expect(check.errors.some(e => e.startsWith('CRITICAL_MODIFIER_DROPPED:空腹'))).to.equal(true);
  });

  it('prevents sequence collapse in 「先喝水，再吃药」', function() {
    const src = '先喝水，再吃药';
    const ir = parseLocalClauseIr(src);
    expect(ir.clauses).to.have.length(2);
    expect(validateClauseIr(src, ir).ok).to.equal(true);

    const collapsed = {
      version: CLAUSE_IR_VERSION,
      sourceText: src,
      clauses: [ir.clauses[0]]
    };
    const check = validateClauseIr(src, collapsed);
    expect(check.ok).to.equal(false);
    expect(check.errors).to.include('SEQUENCE_COLLAPSED');
  });

  it('distinguishes opposite transfer directions with anonymized local person placeholders', function() {
    const people = [{ id: 'p1', name: '小林', placeholder: 'PERSON_1' }];
    const giveToLin = parseLocalClauseIr('我把水递给小林', [], { matchedLocalPeople: people });
    const linToMe = parseLocalClauseIr('小林把水递给我', [], { matchedLocalPeople: people });

    expect(giveToLin.clauses[0].agent.localRef).to.equal('SELF');
    expect(giveToLin.clauses[0].recipient.localRef).to.equal('PERSON_1');
    expect(linToMe.clauses[0].agent.localRef).to.equal('PERSON_1');
    expect(linToMe.clauses[0].recipient.localRef).to.equal('SELF');

    expect(validateClauseIr('我把水递给小林', giveToLin, { matchedLocalPeople: people }).ok).to.equal(true);
    expect(getClauseVisualFingerprint(giveToLin)).to.not.equal(getClauseVisualFingerprint(linToMe));
  });

  ['现在别吃药但饭后可以吃', '现在别吃药但是饭后可以吃'].forEach(src => {
    it(`splits contrast negation without punctuation in 「${src}」`, function() {
      const ir = parseLocalClauseIr(src);
      expect(ir.clauses).to.have.length(2);
      expect(ir.clauses[0].text).to.equal('现在别吃药');
      expect(ir.clauses[0].polarity).to.equal('negated');
      expect(ir.clauses[0].temporal.text).to.equal('现在');
      expect(ir.clauses[0].action.lemma).to.equal('吃药');

      expect(ir.clauses[1].polarity).to.equal('affirmed');
      expect(ir.clauses[1].temporal.text).to.equal('饭后');
      expect(ir.clauses[1].modifiers).to.include('饭后');
      expect(ir.clauses[1].action.lemma).to.equal('吃药');
      expect(ir.clauses[1].action.inheritedFrom).to.equal('c1.action');

      expect(validateClauseIr(src, ir)).to.deep.equal({ ok: true, errors: [] });
    });
  });

  it('splits 「不要热水但要冷水」 into negated/affirmed clauses without inheriting 热水', function() {
    const src = '不要热水但要冷水';
    const ir = parseLocalClauseIr(src);
    expect(ir.clauses).to.have.length(2);
    expect(ir.clauses[0].polarity).to.equal('negated');
    expect(ir.clauses[0].modifiers).to.include('热水');
    expect(ir.clauses[1].polarity).to.equal('affirmed');
    expect(ir.clauses[1].modifiers).to.include('冷水');
    expect(ir.clauses[1].modifiers).to.not.include('热水');
    expect(validateClauseIr(src, ir)).to.deep.equal({ ok: true, errors: [] });
  });
});
