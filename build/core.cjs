// Dafny program Kernel.dfy compiled into JavaScript
// Copyright by the contributors to the Dafny Project
// SPDX-License-Identifier: MIT

const BigNumber = require('bignumber.js').clone();
BigNumber.config({ MODULO_MODE: BigNumber.EUCLID })
let _dafny = (function() {
  let $module = {};
  $module.areEqual = function(a, b) {
    if (typeof a === 'string' && b instanceof _dafny.Seq) {
      // Seq.equals(string) works as expected,
      // and the catch-all else block handles that direction.
      // But the opposite direction doesn't work; handle it here.
      return b.equals(a);
    } else if (typeof a === 'number' && BigNumber.isBigNumber(b)) {
      // This conditional would be correct even without the `typeof a` part,
      // but in most cases it's probably faster to short-circuit on a `typeof`
      // than to call `isBigNumber`. (But it remains to properly test this.)
      return b.isEqualTo(a);
    } else if (typeof a !== 'object' || a === null || b === null) {
      return a === b;
    } else if (BigNumber.isBigNumber(a)) {
      return a.isEqualTo(b);
    } else if (a._tname !== undefined || (Array.isArray(a) && a.constructor.name == "Array")) {
      return a === b;  // pointer equality
    } else {
      return a.equals(b);  // value-type equality
    }
  }
  $module.toString = function(a) {
    if (a === null) {
      return "null";
    } else if (typeof a === "number") {
      return a.toFixed();
    } else if (BigNumber.isBigNumber(a)) {
      return a.toFixed();
    } else if (a._tname !== undefined) {
      return a._tname;
    } else {
      return a.toString();
    }
  }
  $module.escapeCharacter = function(cp) {
    let s = String.fromCodePoint(cp.value)
    switch (s) {
      case '\n': return "\\n";
      case '\r': return "\\r";
      case '\t': return "\\t";
      case '\0': return "\\0";
      case '\'': return "\\'";
      case '\"': return "\\\"";
      case '\\': return "\\\\";
      default: return s;
    };
  }
  $module.NewObject = function() {
    return { _tname: "object" };
  }
  $module.InstanceOfTrait = function(obj, trait) {
    return obj._parentTraits !== undefined && obj._parentTraits().includes(trait);
  }
  $module.Rtd_bool = class {
    static get Default() { return false; }
  }
  $module.Rtd_char = class {
    static get Default() { return 'D'; }  // See CharType.DefaultValue in Dafny source code
  }
  $module.Rtd_codepoint = class {
    static get Default() { return new _dafny.CodePoint('D'.codePointAt(0)); }
  }
  $module.Rtd_int = class {
    static get Default() { return BigNumber(0); }
  }
  $module.Rtd_number = class {
    static get Default() { return 0; }
  }
  $module.Rtd_ref = class {
    static get Default() { return null; }
  }
  $module.Rtd_array = class {
    static get Default() { return []; }
  }
  $module.ZERO = new BigNumber(0);
  $module.ONE = new BigNumber(1);
  $module.NUMBER_LIMIT = new BigNumber(0x20).multipliedBy(0x1000000000000);  // 2^53
  $module.Tuple = class Tuple extends Array {
    constructor(...elems) {
      super(...elems);
    }
    toString() {
      return "(" + arrayElementsToString(this) + ")";
    }
    equals(other) {
      if (this === other) {
        return true;
      }
      for (let i = 0; i < this.length; i++) {
        if (!_dafny.areEqual(this[i], other[i])) {
          return false;
        }
      }
      return true;
    }
    static Default(...values) {
      return Tuple.of(...values);
    }
    static Rtd(...rtdArgs) {
      return {
        Default: Tuple.from(rtdArgs, rtd => rtd.Default)
      };
    }
  }
  $module.Set = class Set extends Array {
    constructor() {
      super();
    }
    static get Default() {
      return Set.Empty;
    }
    toString() {
      return "{" + arrayElementsToString(this) + "}";
    }
    static get Empty() {
      if (this._empty === undefined) {
        this._empty = new Set();
      }
      return this._empty;
    }
    static fromElements(...elmts) {
      let s = new Set();
      for (let k of elmts) {
        s.add(k);
      }
      return s;
    }
    contains(k) {
      for (let i = 0; i < this.length; i++) {
        if (_dafny.areEqual(this[i], k)) {
          return true;
        }
      }
      return false;
    }
    add(k) {  // mutates the Set; use only during construction
      if (!this.contains(k)) {
        this.push(k);
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.length !== other.length) {
        return false;
      }
      for (let e of this) {
        if (!other.contains(e)) {
          return false;
        }
      }
      return true;
    }
    get Elements() {
      return this;
    }
    Union(that) {
      if (this.length === 0) {
        return that;
      } else if (that.length === 0) {
        return this;
      } else {
        let s = Set.of(...this);
        for (let k of that) {
          s.add(k);
        }
        return s;
      }
    }
    Intersect(that) {
      if (this.length === 0) {
        return this;
      } else if (that.length === 0) {
        return that;
      } else {
        let s = new Set();
        for (let k of this) {
          if (that.contains(k)) {
            s.push(k);
          }
        }
        return s;
      }
    }
    Difference(that) {
      if (this.length == 0 || that.length == 0) {
        return this;
      } else {
        let s = new Set();
        for (let k of this) {
          if (!that.contains(k)) {
            s.push(k);
          }
        }
        return s;
      }
    }
    IsDisjointFrom(that) {
      for (let k of this) {
        if (that.contains(k)) {
          return false;
        }
      }
      return true;
    }
    IsSubsetOf(that) {
      if (that.length < this.length) {
        return false;
      }
      for (let k of this) {
        if (!that.contains(k)) {
          return false;
        }
      }
      return true;
    }
    IsProperSubsetOf(that) {
      if (that.length <= this.length) {
        return false;
      }
      for (let k of this) {
        if (!that.contains(k)) {
          return false;
        }
      }
      return true;
    }
    get AllSubsets() {
      return this.AllSubsets_();
    }
    *AllSubsets_() {
      // Start by putting all set elements into a list, but don't include null
      let elmts = Array.of(...this);
      let n = elmts.length;
      let which = new Array(n);
      which.fill(false);
      let a = [];
      while (true) {
        yield Set.of(...a);
        // "add 1" to "which", as if doing a carry chain.  For every digit changed, change the membership of the corresponding element in "a".
        let i = 0;
        for (; i < n && which[i]; i++) {
          which[i] = false;
          // remove elmts[i] from a
          for (let j = 0; j < a.length; j++) {
            if (_dafny.areEqual(a[j], elmts[i])) {
              // move the last element of a into slot j
              a[j] = a[-1];
              a.pop();
              break;
            }
          }
        }
        if (i === n) {
          // we have cycled through all the subsets
          break;
        }
        which[i] = true;
        a.push(elmts[i]);
      }
    }
  }
  $module.MultiSet = class MultiSet extends Array {
    constructor() {
      super();
    }
    static get Default() {
      return MultiSet.Empty;
    }
    toString() {
      let s = "multiset{";
      let sep = "";
      for (let e of this) {
        let [k, n] = e;
        let ks = _dafny.toString(k);
        while (!n.isZero()) {
          n = n.minus(1);
          s += sep + ks;
          sep = ", ";
        }
      }
      s += "}";
      return s;
    }
    static get Empty() {
      if (this._empty === undefined) {
        this._empty = new MultiSet();
      }
      return this._empty;
    }
    static fromElements(...elmts) {
      let s = new MultiSet();
      for (let e of elmts) {
        s.add(e, _dafny.ONE);
      }
      return s;
    }
    static FromArray(arr) {
      let s = new MultiSet();
      for (let e of arr) {
        s.add(e, _dafny.ONE);
      }
      return s;
    }
    cardinality() {
      let c = _dafny.ZERO;
      for (let e of this) {
        let [k, n] = e;
        c = c.plus(n);
      }
      return c;
    }
    clone() {
      let s = new MultiSet();
      for (let e of this) {
        let [k, n] = e;
        s.push([k, n]);  // make sure to create a new array [k, n] here
      }
      return s;
    }
    findIndex(k) {
      for (let i = 0; i < this.length; i++) {
        if (_dafny.areEqual(this[i][0], k)) {
          return i;
        }
      }
      return this.length;
    }
    get(k) {
      let i = this.findIndex(k);
      if (i === this.length) {
        return _dafny.ZERO;
      } else {
        return this[i][1];
      }
    }
    contains(k) {
      return !this.get(k).isZero();
    }
    add(k, n) {
      let i = this.findIndex(k);
      if (i === this.length) {
        this.push([k, n]);
      } else {
        let m = this[i][1];
        this[i] = [k, m.plus(n)];
      }
    }
    update(k, n) {
      let i = this.findIndex(k);
      if (i < this.length && this[i][1].isEqualTo(n)) {
        return this;
      } else if (i === this.length && n.isZero()) {
        return this;
      } else if (i === this.length) {
        let m = this.slice();
        m.push([k, n]);
        return m;
      } else {
        let m = this.slice();
        m[i] = [k, n];
        return m;
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      }
      for (let e of this) {
        let [k, n] = e;
        let m = other.get(k);
        if (!n.isEqualTo(m)) {
          return false;
        }
      }
      return this.cardinality().isEqualTo(other.cardinality());
    }
    get Elements() {
      return this.Elements_();
    }
    *Elements_() {
      for (let i = 0; i < this.length; i++) {
        let [k, n] = this[i];
        while (!n.isZero()) {
          yield k;
          n = n.minus(1);
        }
      }
    }
    get UniqueElements() {
      return this.UniqueElements_();
    }
    *UniqueElements_() {
      for (let e of this) {
        let [k, n] = e;
        if (!n.isZero()) {
          yield k;
        }
      }
    }
    Union(that) {
      if (this.length === 0) {
        return that;
      } else if (that.length === 0) {
        return this;
      } else {
        let s = this.clone();
        for (let e of that) {
          let [k, n] = e;
          s.add(k, n);
        }
        return s;
      }
    }
    Intersect(that) {
      if (this.length === 0) {
        return this;
      } else if (that.length === 0) {
        return that;
      } else {
        let s = new MultiSet();
        for (let e of this) {
          let [k, n] = e;
          let m = that.get(k);
          if (!m.isZero()) {
            s.push([k, m.isLessThan(n) ? m : n]);
          }
        }
        return s;
      }
    }
    Difference(that) {
      if (this.length === 0 || that.length === 0) {
        return this;
      } else {
        let s = new MultiSet();
        for (let e of this) {
          let [k, n] = e;
          let d = n.minus(that.get(k));
          if (d.isGreaterThan(0)) {
            s.push([k, d]);
          }
        }
        return s;
      }
    }
    IsDisjointFrom(that) {
      let intersection = this.Intersect(that);
      return intersection.cardinality().isZero();
    }
    IsSubsetOf(that) {
      for (let e of this) {
        let [k, n] = e;
        let m = that.get(k);
        if (!n.isLessThanOrEqualTo(m)) {
          return false;
        }
      }
      return true;
    }
    IsProperSubsetOf(that) {
      return this.IsSubsetOf(that) && this.cardinality().isLessThan(that.cardinality());
    }
  }
  $module.CodePoint = class CodePoint {
    constructor(value) {
      this.value = value
    }
    equals(other) {
      if (this === other) {
        return true;
      }
      return this.value === other.value
    }
    isLessThan(other) {
      return this.value < other.value
    }
    isLessThanOrEqual(other) {
      return this.value <= other.value
    }
    toString() {
      return "'" + $module.escapeCharacter(this) + "'";
    }
    static isCodePoint(i) {
      return (
        (_dafny.ZERO.isLessThanOrEqualTo(i) && i.isLessThan(new BigNumber(0xD800))) ||
        (new BigNumber(0xE000).isLessThanOrEqualTo(i) && i.isLessThan(new BigNumber(0x11_0000))))
    }
  }
  $module.Seq = class Seq extends Array {
    constructor(...elems) {
      super(...elems);
    }
    static get Default() {
      return Seq.of();
    }
    static Create(n, init) {
      return Seq.from({length: n}, (_, i) => init(new BigNumber(i)));
    }
    static UnicodeFromString(s) {
      return new Seq(...([...s].map(c => new _dafny.CodePoint(c.codePointAt(0)))))
    }
    toString() {
      return "[" + arrayElementsToString(this) + "]";
    }
    toVerbatimString(asLiteral) {
      if (asLiteral) {
        return '"' + this.map(c => _dafny.escapeCharacter(c)).join("") + '"';
      } else {
        return this.map(c => String.fromCodePoint(c.value)).join("");
      }
    }
    static update(s, i, v) {
      if (typeof s === "string") {
        let p = s.slice(0, i);
        let q = s.slice(i.toNumber() + 1);
        return p.concat(v, q);
      } else {
        let t = s.slice();
        t[i] = v;
        return t;
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.length !== other.length) {
        return false;
      }
      for (let i = 0; i < this.length; i++) {
        if (!_dafny.areEqual(this[i], other[i])) {
          return false;
        }
      }
      return true;
    }
    static contains(s, k) {
      if (typeof s === "string") {
        return s.includes(k);
      } else {
        for (let x of s) {
          if (_dafny.areEqual(x, k)) {
            return true;
          }
        }
        return false;
      }
    }
    get Elements() {
      return this;
    }
    get UniqueElements() {
      return _dafny.Set.fromElements(...this);
    }
    static Concat(a, b) {
      if (typeof a === "string" || typeof b === "string") {
        // string concatenation, so make sure both operands are strings before concatenating
        if (typeof a !== "string") {
          // a must be a Seq
          a = a.join("");
        }
        if (typeof b !== "string") {
          // b must be a Seq
          b = b.join("");
        }
        return a + b;
      } else {
        // ordinary concatenation
        let r = Seq.of(...a);
        r.push(...b);
        return r;
      }
    }
    static JoinIfPossible(x) {
      try { return x.join(""); } catch(_error) { return x; }
    }
    static IsPrefixOf(a, b) {
      if (b.length < a.length) {
        return false;
      }
      for (let i = 0; i < a.length; i++) {
        if (!_dafny.areEqual(a[i], b[i])) {
          return false;
        }
      }
      return true;
    }
    static IsProperPrefixOf(a, b) {
      if (b.length <= a.length) {
        return false;
      }
      for (let i = 0; i < a.length; i++) {
        if (!_dafny.areEqual(a[i], b[i])) {
          return false;
        }
      }
      return true;
    }
  }
  $module.Map = class Map extends Array {
    constructor() {
      super();
    }
    static get Default() {
      return Map.of();
    }
    toString() {
      return "map[" + this.map(maplet => _dafny.toString(maplet[0]) + " := " + _dafny.toString(maplet[1])).join(", ") + "]";
    }
    static get Empty() {
      if (this._empty === undefined) {
        this._empty = new Map();
      }
      return this._empty;
    }
    findIndex(k) {
      for (let i = 0; i < this.length; i++) {
        if (_dafny.areEqual(this[i][0], k)) {
          return i;
        }
      }
      return this.length;
    }
    get(k) {
      let i = this.findIndex(k);
      if (i === this.length) {
        return undefined;
      } else {
        return this[i][1];
      }
    }
    contains(k) {
      return this.findIndex(k) < this.length;
    }
    update(k, v) {
      let m = this.slice();
      m.updateUnsafe(k, v);
      return m;
    }
    // Similar to update, but make the modification in-place.
    // Meant to be used in the map constructor.
    updateUnsafe(k, v) {
      let m = this;
      let i = m.findIndex(k);
      m[i] = [k, v];
      return m;
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.length !== other.length) {
        return false;
      }
      for (let e of this) {
        let [k, v] = e;
        let w = other.get(k);
        if (w === undefined || !_dafny.areEqual(v, w)) {
          return false;
        }
      }
      return true;
    }
    get Keys() {
      let s = new _dafny.Set();
      for (let e of this) {
        let [k, v] = e;
        s.push(k);
      }
      return s;
    }
    get Values() {
      let s = new _dafny.Set();
      for (let e of this) {
        let [k, v] = e;
        s.add(v);
      }
      return s;
    }
    get Items() {
      let s = new _dafny.Set();
      for (let e of this) {
        let [k, v] = e;
        s.push(_dafny.Tuple.of(k, v));
      }
      return s;
    }
    Merge(that) {
      let m = that.slice();
      for (let e of this) {
        let [k, v] = e;
        let i = m.findIndex(k);
        if (i == m.length) {
          m[i] = [k, v];
        }
      }
      return m;
    }
    Subtract(keys) {
      if (this.length === 0 || keys.length === 0) {
        return this;
      }
      let m = new Map();
      for (let e of this) {
        let [k, v] = e;
        if (!keys.contains(k)) {
          m[m.length] = e;
        }
      }
      return m;
    }
  }
  $module.newArray = function(initValue, ...dims) {
    return { dims: dims, elmts: buildArray(initValue, ...dims) };
  }
  $module.BigOrdinal = class BigOrdinal {
    static get Default() {
      return _dafny.ZERO;
    }
    static IsLimit(ord) {
      return ord.isZero();
    }
    static IsSucc(ord) {
      return ord.isGreaterThan(0);
    }
    static Offset(ord) {
      return ord;
    }
    static IsNat(ord) {
      return true;  // at run time, every ORDINAL is a natural number
    }
  }
  $module.BigRational = class BigRational {
    static get ZERO() {
      if (this._zero === undefined) {
        this._zero = new BigRational(_dafny.ZERO);
      }
      return this._zero;
    }
    constructor (n, d) {
      // requires d === undefined || 1 <= d
      this.num = n;
      this.den = d === undefined ? _dafny.ONE : d;
      // invariant 1 <= den || (num == 0 && den == 0)
    }
    static get Default() {
      return _dafny.BigRational.ZERO;
    }
    // We need to deal with the special case `num == 0 && den == 0`, because
    // that's what C#'s default struct constructor will produce for BigRational. :(
    // To deal with it, we ignore `den` when `num` is 0.
    toString() {
      if (this.num.isZero() || this.den.isEqualTo(1)) {
        return this.num.toFixed() + ".0";
      }
      let answer = this.dividesAPowerOf10(this.den);
      if (answer !== undefined) {
        let n = this.num.multipliedBy(answer[0]);
        let log10 = answer[1];
        let sign, digits;
        if (this.num.isLessThan(0)) {
          sign = "-"; digits = n.negated().toFixed();
        } else {
          sign = ""; digits = n.toFixed();
        }
        if (log10 < digits.length) {
          let digitCount = digits.length - log10;
          return sign + digits.slice(0, digitCount) + "." + digits.slice(digitCount);
        } else {
          return sign + "0." + "0".repeat(log10 - digits.length) + digits;
        }
      } else {
        return "(" + this.num.toFixed() + ".0 / " + this.den.toFixed() + ".0)";
      }
    }
    isPowerOf10(x) {
      if (x.isZero()) {
        return undefined;
      }
      let log10 = 0;
      while (true) {  // invariant: x != 0 && x * 10^log10 == old(x)
        if (x.isEqualTo(1)) {
          return log10;
        } else if (x.mod(10).isZero()) {
          log10++;
          x = x.dividedToIntegerBy(10);
        } else {
          return undefined;
        }
      }
    }
    dividesAPowerOf10(i) {
      let factor = _dafny.ONE;
      let log10 = 0;
      if (i.isLessThanOrEqualTo(_dafny.ZERO)) {
        return undefined;
      }

      // invariant: 1 <= i && i * 10^log10 == factor * old(i)
      while (i.mod(10).isZero()) {
        i = i.dividedToIntegerBy(10);
       log10++;
      }

      while (i.mod(5).isZero()) {
        i = i.dividedToIntegerBy(5);
        factor = factor.multipliedBy(2);
        log10++;
      }
      while (i.mod(2).isZero()) {
        i = i.dividedToIntegerBy(2);
        factor = factor.multipliedBy(5);
        log10++;
      }

      if (i.isEqualTo(_dafny.ONE)) {
        return [factor, log10];
      } else {
        return undefined;
      }
    }
    toBigNumber() {
      if (this.num.isZero() || this.den.isEqualTo(1)) {
        return this.num;
      } else if (this.num.isGreaterThan(0)) {
        return this.num.dividedToIntegerBy(this.den);
      } else {
        return this.num.minus(this.den).plus(1).dividedToIntegerBy(this.den);
      }
    }
    isInteger() {
      return this.equals(new _dafny.BigRational(this.toBigNumber(), _dafny.ONE));
    }
    // Returns values such that aa/dd == a and bb/dd == b.
    normalize(b) {
      let a = this;
      let aa, bb, dd;
      if (a.num.isZero()) {
        aa = a.num;
        bb = b.num;
        dd = b.den;
      } else if (b.num.isZero()) {
        aa = a.num;
        dd = a.den;
        bb = b.num;
      } else {
        let gcd = BigNumberGcd(a.den, b.den);
        let xx = a.den.dividedToIntegerBy(gcd);
        let yy = b.den.dividedToIntegerBy(gcd);
        // We now have a == a.num / (xx * gcd) and b == b.num / (yy * gcd).
        aa = a.num.multipliedBy(yy);
        bb = b.num.multipliedBy(xx);
        dd = a.den.multipliedBy(yy);
      }
      return [aa, bb, dd];
    }
    compareTo(that) {
      // simple things first
      let asign = this.num.isZero() ? 0 : this.num.isLessThan(0) ? -1 : 1;
      let bsign = that.num.isZero() ? 0 : that.num.isLessThan(0) ? -1 : 1;
      if (asign < 0 && 0 <= bsign) {
        return -1;
      } else if (asign <= 0 && 0 < bsign) {
        return -1;
      } else if (bsign < 0 && 0 <= asign) {
        return 1;
      } else if (bsign <= 0 && 0 < asign) {
        return 1;
      }
      let [aa, bb, dd] = this.normalize(that);
      if (aa.isLessThan(bb)) {
        return -1;
      } else if (aa.isEqualTo(bb)){
        return 0;
      } else {
        return 1;
      }
    }
    equals(that) {
      return this.compareTo(that) === 0;
    }
    isLessThan(that) {
      return this.compareTo(that) < 0;
    }
    isAtMost(that) {
      return this.compareTo(that) <= 0;
    }
    plus(b) {
      let [aa, bb, dd] = this.normalize(b);
      return new BigRational(aa.plus(bb), dd);
    }
    minus(b) {
      let [aa, bb, dd] = this.normalize(b);
      return new BigRational(aa.minus(bb), dd);
    }
    negated() {
      return new BigRational(this.num.negated(), this.den);
    }
    multipliedBy(b) {
      return new BigRational(this.num.multipliedBy(b.num), this.den.multipliedBy(b.den));
    }
    dividedBy(b) {
      let a = this;
      // Compute the reciprocal of b
      let bReciprocal;
      if (b.num.isGreaterThan(0)) {
        bReciprocal = new BigRational(b.den, b.num);
      } else {
        // this is the case b.num < 0
        bReciprocal = new BigRational(b.den.negated(), b.num.negated());
      }
      return a.multipliedBy(bReciprocal);
    }
  }
  $module.EuclideanDivisionNumber = function(a, b) {
    if (0 <= a) {
      if (0 <= b) {
        // +a +b: a/b
        return Math.floor(a / b);
      } else {
        // +a -b: -(a/(-b))
        return -Math.floor(a / -b);
      }
    } else {
      if (0 <= b) {
        // -a +b: -((-a-1)/b) - 1
        return -Math.floor((-a-1) / b) - 1;
      } else {
        // -a -b: ((-a-1)/(-b)) + 1
        return Math.floor((-a-1) / -b) + 1;
      }
    }
  }
  $module.EuclideanDivision = function(a, b) {
    if (a.isGreaterThanOrEqualTo(0)) {
      if (b.isGreaterThanOrEqualTo(0)) {
        // +a +b: a/b
        return a.dividedToIntegerBy(b);
      } else {
        // +a -b: -(a/(-b))
        return a.dividedToIntegerBy(b.negated()).negated();
      }
    } else {
      if (b.isGreaterThanOrEqualTo(0)) {
        // -a +b: -((-a-1)/b) - 1
        return a.negated().minus(1).dividedToIntegerBy(b).negated().minus(1);
      } else {
        // -a -b: ((-a-1)/(-b)) + 1
        return a.negated().minus(1).dividedToIntegerBy(b.negated()).plus(1);
      }
    }
  }
  $module.EuclideanModuloNumber = function(a, b) {
    let bp = Math.abs(b);
    if (0 <= a) {
      // +a: a % bp
      return a % bp;
    } else {
      // c = ((-a) % bp)
      // -a: bp - c if c > 0
      // -a: 0 if c == 0
      let c = (-a) % bp;
      return c === 0 ? c : bp - c;
    }
  }
  $module.ShiftLeft = function(b, n) {
    return b.multipliedBy(new BigNumber(2).exponentiatedBy(n));
  }
  $module.ShiftRight = function(b, n) {
    return b.dividedToIntegerBy(new BigNumber(2).exponentiatedBy(n));
  }
  $module.RotateLeft = function(b, n, w) {  // truncate(b << n) | (b >> (w - n))
    let x = _dafny.ShiftLeft(b, n).mod(new BigNumber(2).exponentiatedBy(w));
    let y = _dafny.ShiftRight(b, w - n);
    return x.plus(y);
  }
  $module.RotateRight = function(b, n, w) {  // (b >> n) | truncate(b << (w - n))
    let x = _dafny.ShiftRight(b, n);
    let y = _dafny.ShiftLeft(b, w - n).mod(new BigNumber(2).exponentiatedBy(w));;
    return x.plus(y);
  }
  $module.BitwiseAnd = function(a, b) {
    let r = _dafny.ZERO;
    const m = _dafny.NUMBER_LIMIT;  // 2^53
    let h = _dafny.ONE;
    while (!a.isZero() && !b.isZero()) {
      let a0 = a.mod(m);
      let b0 = b.mod(m);
      r = r.plus(h.multipliedBy(a0 & b0));
      a = a.dividedToIntegerBy(m);
      b = b.dividedToIntegerBy(m);
      h = h.multipliedBy(m);
    }
    return r;
  }
  $module.BitwiseOr = function(a, b) {
    let r = _dafny.ZERO;
    const m = _dafny.NUMBER_LIMIT;  // 2^53
    let h = _dafny.ONE;
    while (!a.isZero() && !b.isZero()) {
      let a0 = a.mod(m);
      let b0 = b.mod(m);
      r = r.plus(h.multipliedBy(a0 | b0));
      a = a.dividedToIntegerBy(m);
      b = b.dividedToIntegerBy(m);
      h = h.multipliedBy(m);
    }
    r = r.plus(h.multipliedBy(a | b));
    return r;
  }
  $module.BitwiseXor = function(a, b) {
    let r = _dafny.ZERO;
    const m = _dafny.NUMBER_LIMIT;  // 2^53
    let h = _dafny.ONE;
    while (!a.isZero() && !b.isZero()) {
      let a0 = a.mod(m);
      let b0 = b.mod(m);
      r = r.plus(h.multipliedBy(a0 ^ b0));
      a = a.dividedToIntegerBy(m);
      b = b.dividedToIntegerBy(m);
      h = h.multipliedBy(m);
    }
    r = r.plus(h.multipliedBy(a | b));
    return r;
  }
  $module.BitwiseNot = function(a, bits) {
    let r = _dafny.ZERO;
    let h = _dafny.ONE;
    for (let i = 0; i < bits; i++) {
      let bit = a.mod(2);
      if (bit.isZero()) {
        r = r.plus(h);
      }
      a = a.dividedToIntegerBy(2);
      h = h.multipliedBy(2);
    }
    return r;
  }
  $module.Quantifier = function(vals, frall, pred) {
    for (let u of vals) {
      if (pred(u) !== frall) { return !frall; }
    }
    return frall;
  }
  $module.PlusChar = function(a, b) {
    return String.fromCharCode(a.charCodeAt(0) + b.charCodeAt(0));
  }
  $module.UnicodePlusChar = function(a, b) {
    return new _dafny.CodePoint(a.value + b.value);
  }
  $module.MinusChar = function(a, b) {
    return String.fromCharCode(a.charCodeAt(0) - b.charCodeAt(0));
  }
  $module.UnicodeMinusChar = function(a, b) {
    return new _dafny.CodePoint(a.value - b.value);
  }
  $module.AllBooleans = function*() {
    yield false;
    yield true;
  }
  $module.AllChars = function*() {
    for (let i = 0; i < 0x10000; i++) {
      yield String.fromCharCode(i);
    }
  }
  $module.AllUnicodeChars = function*() {
    for (let i = 0; i < 0xD800; i++) {
      yield new _dafny.CodePoint(i);
    }
    for (let i = 0xE0000; i < 0x110000; i++) {
      yield new _dafny.CodePoint(i);
    }
  }
  $module.AllIntegers = function*() {
    yield _dafny.ZERO;
    for (let j = _dafny.ONE;; j = j.plus(1)) {
      yield j;
      yield j.negated();
    }
  }
  $module.IntegerRange = function*(lo, hi) {
    if (lo === null) {
      while (true) {
        hi = hi.minus(1);
        yield hi;
      }
    } else if (hi === null) {
      while (true) {
        yield lo;
        lo = lo.plus(1);
      }
    } else {
      while (lo.isLessThan(hi)) {
        yield lo;
        lo = lo.plus(1);
      }
    }
  }
  $module.SingleValue = function*(v) {
    yield v;
  }
  $module.HaltException = class HaltException extends Error {
    constructor(message) {
      super(message)
    }
  }
  $module.HandleHaltExceptions = function(f) {
    try {
      f()
    } catch (e) {
      if (e instanceof _dafny.HaltException) {
        process.stdout.write("[Program halted] " + e.message + "\n")
        process.exitCode = 1
      } else {
        throw e
      }
    }
  }
  $module.FromMainArguments = function(args) {
    var a = [...args];
    a.splice(0, 2, args[0] + " " + args[1]);
    return a;
  }
  $module.UnicodeFromMainArguments = function(args) {
    return $module.FromMainArguments(args).map(_dafny.Seq.UnicodeFromString);
  }
  return $module;

  // What follows are routines private to the Dafny runtime
  function buildArray(initValue, ...dims) {
    if (dims.length === 0) {
      return initValue;
    } else {
      let a = Array(dims[0].toNumber());
      let b = Array.from(a, (x) => buildArray(initValue, ...dims.slice(1)));
      return b;
    }
  }
  function arrayElementsToString(a) {
    // like `a.join(", ")`, but calling _dafny.toString(x) on every element x instead of x.toString()
    let s = "";
    let sep = "";
    for (let x of a) {
      s += sep + _dafny.toString(x);
      sep = ", ";
    }
    return s;
  }
  function BigNumberGcd(a, b){  // gcd of two non-negative BigNumber's
    while (true) {
      if (a.isZero()) {
        return b;
      } else if (b.isZero()) {
        return a;
      }
      if (a.isLessThan(b)) {
        b = b.modulo(a);
      } else {
        a = a.modulo(b);
      }
    }
  }
})();
// Dafny program systemModulePopulator.dfy compiled into JavaScript
let _System = (function() {
  let $module = {};

  $module.nat = class nat {
    constructor () {
    }
    static get Default() {
      return _dafny.ZERO;
    }
    static _Is(__source) {
      let _0_x = (__source);
      return (_dafny.ZERO).isLessThanOrEqualTo(_0_x);
    }
  };

  return $module;
})(); // end of module _System
let _module = (function() {
  let $module = {};

  $module.__default = class __default {
    constructor () {
      this._tname = "_module._default";
    }
    _parentTraits() {
      return [];
    }
    static Aligned(s, pos, size) {
      return ((new BigNumber((pos).length)).isEqualTo(_module.__default.Count(s))) && (_dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((pos).length)), true, function (_forall_var_0) {
        let _0_i = _forall_var_0;
        if (_System.nat._Is(_0_i)) {
          return !((_0_i).isLessThan(new BigNumber((pos).length))) || ((((pos)[_0_i]).isLessThan(size)) && (((_0_i).isEqualTo(_dafny.ZERO)) || (((pos)[(_0_i).minus(_dafny.ONE)]).isLessThan((pos)[_0_i]))));
        } else {
          return true;
        }
      }));
    };
    static Lift(s, pos, i) {
      return _module.Span.create_Span((pos)[_module.__default.Cut(s, i)], ((pos)[(_module.__default.Cut(s, (i).plus(_dafny.ONE))).minus(_dafny.ONE)]).plus(_dafny.ONE));
    };
    static Plan(ws, system) {
      let actions = [];
      let _init0 = function (_0___v0) {
        return _module.Action.create_Pass();
      };
      let _nw0 = Array((new BigNumber((system).length)).toNumber());
      for (let _i0_0 = 0; _i0_0 < new BigNumber(_nw0.length); _i0_0++) {
        _nw0[_i0_0] = _init0(new BigNumber(_i0_0));
      }
      actions = _nw0;
      let _hi0 = new BigNumber((ws).length);
      for (let _1_i = _dafny.ZERO; _1_i.isLessThan(_hi0); _1_i = _1_i.plus(_dafny.ONE)) {
        let _2_w;
        _2_w = (ws)[_1_i];
        let _hi1 = (_2_w).dtor_hi;
        for (let _3_k = (_2_w).dtor_lo; _3_k.isLessThan(_hi1); _3_k = _3_k.plus(_dafny.ONE)) {
          if ((_3_k).isEqualTo((_2_w).dtor_lo)) {
            (actions)[(_3_k)] = _module.Action.create_Show(_1_i);
          } else if ((system)[_3_k]) {
            (actions)[(_3_k)] = _module.Action.create_Pass();
          } else {
            (actions)[(_3_k)] = _module.Action.create_Hide();
          }
        }
      }
      return actions;
    }
    static Project(s, pos, system) {
      let actions = [];
      let _0_ws;
      _0_ws = _dafny.Seq.Create(new BigNumber(((s).dtor_roots).length), ((_1_s, _2_pos) => function (_3_i) {
        return _module.__default.Lift(_1_s, _2_pos, _3_i);
      })(s, pos));
      let _out0;
      _out0 = _module.__default.Plan(_0_ws, system);
      actions = _out0;
      return actions;
    }
    static Slice(xs, a, b) {
      if (((a).isLessThanOrEqualTo(b)) && ((b).isLessThanOrEqualTo(new BigNumber((xs).length)))) {
        return (xs).slice(a, b);
      } else {
        return _dafny.Seq.of();
      }
    };
    static Resolve(block, id, edit, wasBlock, oldId, oldEdit, snapshot) {
      if ((((block) === (wasBlock)) && (_dafny.areEqual(id, oldId))) && ((block) || (_dafny.areEqual(edit, oldEdit)))) {
        return _module.View.create_Visible(snapshot);
      } else {
        return _module.View.create_Hidden();
      }
    };
    static Decide(yielding, critical, soft, armed, grew, due) {
      if (!(yielding)) {
        return _module.Trigger.create_Quiet();
      } else if (critical) {
        return _module.Trigger.create_Critical();
      } else if (!(soft)) {
        return _module.Trigger.create_Quiet();
      } else if ((!(armed)) && (grew)) {
        return _module.Trigger.create_Soft();
      } else if (due) {
        return _module.Trigger.create_Iteration();
      } else if (armed) {
        return _module.Trigger.create_Soft();
      } else {
        return _module.Trigger.create_Quiet();
      }
    };
    static Offer(seen, safe, trigger) {
      return ((!(seen)) && (safe)) && (!((trigger).is_Quiet));
    };
    static Finish(seen, safe, trigger, written) {
      let _0_emit = (_module.__default.Offer(seen, safe, trigger)) && (written);
      return _module.Delivery.create_Delivery((seen) || (_0_emit), _0_emit);
    };
    static Screen(s, raw, floor, step, ticks, open, critical, worthwhile, p) {
      if ((!(open)) || ((s).is_Waiting)) {
        return _module.Trigger.create_Quiet();
      } else if (critical) {
        return _module.Trigger.create_Critical();
      } else if (((((raw).isLessThan(floor)) || (!(_module.__default.Cool(s, raw, step, ticks)))) || (!(worthwhile))) || ((p).is_Critical)) {
        return _module.Trigger.create_Quiet();
      } else {
        return p;
      }
    };
    static Assess(m, compatible, t, raw, step, ticks, closed, cert) {
      if ((t).is_Quiet) {
        return _module.GateReason.create_NoOffer();
      } else if ((!(compatible)) || ((m).is_Waiting)) {
        return _module.GateReason.create_Incompatible();
      } else if ((t).is_Critical) {
        return _module.GateReason.create_CriticalPass();
      } else if (((step).isEqualTo(_dafny.ZERO)) || ((ticks).isEqualTo(_dafny.ZERO))) {
        return _module.GateReason.create_CertUnknown();
      } else if (!(_module.__default.Cool(m, raw, step, ticks))) {
        return _module.GateReason.create_Cooldown();
      } else if (!(closed)) {
        return _module.GateReason.create_NoClosure();
      } else {
        let _source0 = _module.__default.Compare(cert);
        {
          if (_source0.is_Positive) {
            return _module.GateReason.create_CertPositive();
          }
        }
        {
          if (_source0.is_NonPositive) {
            return _module.GateReason.create_CertNonPositive();
          }
        }
        {
          return _module.GateReason.create_CertUnknown();
        }
      }
    };
    static GateTrigger(t, reason, economic) {
      if (!(economic)) {
        return t;
      } else if ((((reason).is_Incompatible) || ((reason).is_CriticalPass)) || ((reason).is_CertPositive)) {
        return t;
      } else {
        return _module.Trigger.create_Quiet();
      }
    };
    static GateOffer(seen, safe, t, reason, economic) {
      return _module.__default.Offer(seen, safe, _module.__default.GateTrigger(t, reason, economic));
    };
    static GateFinish(seen, safe, t, reason, economic, written) {
      return _module.__default.Finish(seen, safe, _module.__default.GateTrigger(t, reason, economic), written);
    };
    static Checkpoint(s, owners) {
      let _pat_let_tv0 = s;
      let _pat_let_tv1 = s;
      let _pat_let_tv2 = s;
      return ((_module.__default.Valid(s)) && ((_module.__default.Count(s)).isEqualTo(new BigNumber((owners).length)))) && (_dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((owners).length)), true, function (_forall_var_0) {
        let _0_x = _forall_var_0;
        if (_System.nat._Is(_0_x)) {
          return !((_0_x).isLessThan(new BigNumber((owners).length))) || (function (_pat_let0_0) {
            return function (_1_i) {
              return ((_1_i).isLessThan(new BigNumber(((_pat_let_tv0).dtor_roots).length))) && (((_module.__default.Cut(_pat_let_tv1, _1_i)).isLessThanOrEqualTo(_0_x)) && ((_0_x).isLessThan(_module.__default.Cut(_pat_let_tv2, (_1_i).plus(_dafny.ONE)))));
            }(_pat_let0_0);
          }((owners)[_0_x]));
        } else {
          return true;
        }
      }));
    };
    static Authorize(s, e) {
      if (((e).is_Fold) && (_module.__default.Accept(s, e))) {
        return _module.Decision.create_Permit(_module.Span.create_Span(_module.__default.Cut(s, (e).dtor_l), _module.__default.Cut(s, (e).dtor_r)));
      } else {
        return _module.Decision.create_Reject();
      }
    };
    static Select(s, e, slots) {
      let _0_d = _module.__default.Authorize(s, e);
      if ((_0_d).is_Permit) {
        return _module.Ticket.create_Granted((_0_d).dtor_span, (slots).slice((e).dtor_l, (e).dtor_r));
      } else {
        return _module.Ticket.create_Denied();
      }
    };
    static Dense(a, b, count) {
      return ((a).isLessThanOrEqualTo(b)) && ((count).isEqualTo((b).minus(a)));
    };
    static Due(steps, last, threshold) {
      return ((last).plus(threshold)).isLessThanOrEqualTo(steps);
    };
    static Prunable(later, recent, protectedTool) {
      return (!(protectedTool)) && ((recent).isLessThanOrEqualTo(later));
    };
    static Absorb(s, e, requested, witnesses) {
      let _pat_let_tv0 = s;
      let _pat_let_tv1 = e;
      let _pat_let_tv2 = s;
      let _pat_let_tv3 = e;
      let _pat_let_tv4 = e;
      let _pat_let_tv5 = e;
      let _pat_let_tv6 = s;
      let _pat_let_tv7 = requested;
      let _pat_let_tv8 = e;
      let _pat_let_tv9 = s;
      return (((((e).is_Fold) && (_module.__default.Accept(s, e))) && ((((e).dtor_l).isLessThan(requested)) && ((requested).isLessThan((e).dtor_r)))) && ((new BigNumber((witnesses).length)).isEqualTo(((e).dtor_r).minus(requested)))) && (_dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, (e).dtor_r), true, function (_forall_var_0) {
        let _0_i = _forall_var_0;
        if (_System.nat._Is(_0_i)) {
          return !(((requested).isLessThanOrEqualTo(_0_i)) && ((_0_i).isLessThan((e).dtor_r))) || (function (_pat_let1_0) {
            return function (_1_k) {
              return (((((((_pat_let_tv0).dtor_roots)[_0_i]).dtor_tag).isEqualTo(_dafny.ZERO)) && ((_1_k).isLessThan(new BigNumber(((_pat_let_tv1).dtor_pairs).length)))) && (((_module.__default.Cut(_pat_let_tv2, (_pat_let_tv3).dtor_l)).isLessThanOrEqualTo((((_pat_let_tv4).dtor_pairs)[_1_k])[0])) && (((((_pat_let_tv5).dtor_pairs)[_1_k])[0]).isLessThan(_module.__default.Cut(_pat_let_tv6, _pat_let_tv7))))) && (((((_pat_let_tv8).dtor_pairs)[_1_k])[1]).isEqualTo(_module.__default.Cut(_pat_let_tv9, _0_i)));
            }(_pat_let1_0);
          }((witnesses)[(_0_i).minus(requested)]));
        } else {
          return true;
        }
      }));
    };
    static Advance(s, e) {
      let _source0 = e;
      {
        if (_source0.is_Folded) {
          return _module.Mark.create_Waiting();
        }
      }
      {
        if (_source0.is_Sent) {
          let _0_t = (_source0).raw;
          return _module.Mark.create_Base(_0_t, _dafny.ZERO);
        }
      }
      {
        let _1_t = (_source0).tokens;
        if ((s).is_Waiting) {
          return _module.Mark.create_Base(_1_t, _dafny.ZERO);
        } else if ((s).is_Base) {
          return _module.Mark.create_Base((s).dtor_tokens, ((s).dtor_age).plus(_dafny.ONE));
        } else {
          return _module.Mark.create_Ready();
        }
      }
    };
    static RunFacts(s, xs) {
      TAIL_CALL_START: while (true) {
        if ((new BigNumber((xs).length)).isEqualTo(_dafny.ZERO)) {
          return s;
        } else {
          let _in0 = _module.__default.Advance(s, (xs)[_dafny.ZERO]);
          let _in1 = (xs).slice(_dafny.ONE);
          s = _in0;
          xs = _in1;
          continue TAIL_CALL_START;
        }
      }
    };
    static Compare(c) {
      if ((((!((c).dtor_valid)) || (!((c).dtor_quality))) || (((c).dtor_waitHi).isLessThan((c).dtor_waitLo))) || (((c).dtor_nowHi).isLessThan((c).dtor_nowLo))) {
        return _module.Verdict.create_Unknown();
      } else if ((((c).dtor_nowHi).plus((c).dtor_margin)).isLessThan((c).dtor_waitLo)) {
        return _module.Verdict.create_Positive();
      } else if (((c).dtor_waitHi).isLessThanOrEqualTo(((c).dtor_nowLo).plus((c).dtor_margin))) {
        return _module.Verdict.create_NonPositive();
      } else {
        return _module.Verdict.create_Unknown();
      }
    };
    static Dot(w, x) {
      let _0___accumulator = _dafny.ZERO;
      TAIL_CALL_START: while (true) {
        if ((new BigNumber((w).length)).isEqualTo(_dafny.ZERO)) {
          return (_dafny.ZERO).plus(_0___accumulator);
        } else {
          _0___accumulator = (_0___accumulator).plus(((w)[_dafny.ZERO]).multipliedBy((x)[_dafny.ZERO]));
          let _in0 = (w).slice(_dafny.ONE);
          let _in1 = (x).slice(_dafny.ONE);
          w = _in0;
          x = _in1;
          continue TAIL_CALL_START;
        }
      }
    };
    static PositiveBundle(w, lo, margin) {
      return ((new BigNumber((w).length)).isEqualTo(new BigNumber((lo).length))) && ((margin).isLessThan(_module.__default.Dot(w, lo)));
    };
    static Cool(s, raw, step, ticks) {
      return ((s).is_Ready) || ((((s).is_Base) && ((_dafny.ZERO).isLessThan((s).dtor_age))) && (((((s).dtor_tokens).plus(step)).isLessThanOrEqualTo(raw)) || ((ticks).isLessThanOrEqualTo((s).dtor_age))));
    };
    static BillCert(waitCost, nowCost, margin, quality) {
      return _module.Cert.create_Cert(true, quality, waitCost, waitCost, nowCost, nowCost, margin);
    };
    static UpliftCert(deltaPNum, foldValue, den, nudgeCost, margin, quality) {
      if ((den).isEqualTo(_dafny.ZERO)) {
        return _module.Cert.create_Cert(false, false, _dafny.ZERO, _dafny.ZERO, _dafny.ZERO, _dafny.ZERO, _dafny.ZERO);
      } else {
        let _0_scaledGain = (deltaPNum).multipliedBy(foldValue);
        let _1_scaledCost = (den).multipliedBy(nudgeCost);
        return _module.Cert.create_Cert(true, quality, _0_scaledGain, _0_scaledGain, _1_scaledCost, _1_scaledCost, (den).multipliedBy(margin));
      }
    };
    static HasNonSpace(s) {
      return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((s).length)), false, function (_exists_var_0) {
        let _0_i = _exists_var_0;
        if (_System.nat._Is(_0_i)) {
          return ((_0_i).isLessThan(new BigNumber((s).length))) && ((((!_dafny.areEqual((s)[_0_i], new _dafny.CodePoint(' '.codePointAt(0)))) && (!_dafny.areEqual((s)[_0_i], new _dafny.CodePoint('\t'.codePointAt(0))))) && (!_dafny.areEqual((s)[_0_i], new _dafny.CodePoint('\n'.codePointAt(0))))) && (!_dafny.areEqual((s)[_0_i], new _dafny.CodePoint('\r'.codePointAt(0)))));
        } else {
          return false;
        }
      });
    };
    static MatchesAt(haystack, needle, i) {
      return (((i).plus(new BigNumber((needle).length))).isLessThanOrEqualTo(new BigNumber((haystack).length))) && (_dafny.areEqual((haystack).slice(i, (i).plus(new BigNumber((needle).length))), needle));
    };
    static ContainsSubstr(haystack, needle) {
      return ((new BigNumber((needle).length)).isLessThanOrEqualTo(new BigNumber((haystack).length))) && (_dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, ((new BigNumber((haystack).length)).minus(new BigNumber((needle).length))).plus(_dafny.ONE)), false, function (_exists_var_0) {
        let _0_i = _exists_var_0;
        if (_System.nat._Is(_0_i)) {
          return ((_0_i).isLessThanOrEqualTo((new BigNumber((haystack).length)).minus(new BigNumber((needle).length)))) && (_module.__default.MatchesAt(haystack, needle, _0_i));
        } else {
          return false;
        }
      }));
    };
    static ValidObligationList(xs) {
      return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((xs).length)), true, function (_forall_var_0) {
        let _0_i = _forall_var_0;
        if (_System.nat._Is(_0_i)) {
          return !((_0_i).isLessThan(new BigNumber((xs).length))) || ((_module.__default.HasNonSpace(((xs)[_0_i]).dtor_key)) && (_module.__default.HasNonSpace(((xs)[_0_i]).dtor_value)));
        } else {
          return true;
        }
      });
    };
    static UniqueObligationKeys(xs) {
      return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((xs).length)), true, function (_forall_var_0) {
        let _0_i = _forall_var_0;
        if (_System.nat._Is(_0_i)) {
          return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((xs).length)), true, function (_forall_var_1) {
            let _1_j = _forall_var_1;
            if (_System.nat._Is(_1_j)) {
              return !(((_0_i).isLessThan(_1_j)) && ((_1_j).isLessThan(new BigNumber((xs).length)))) || (!_dafny.areEqual(((xs)[_0_i]).dtor_key, ((xs)[_1_j]).dtor_key));
            } else {
              return true;
            }
          });
        } else {
          return true;
        }
      });
    };
    static HasKey(xs, k) {
      return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((xs).length)), false, function (_exists_var_0) {
        let _0_i = _exists_var_0;
        if (_System.nat._Is(_0_i)) {
          return ((_0_i).isLessThan(new BigNumber((xs).length))) && (_dafny.areEqual(((xs)[_0_i]).dtor_key, k));
        } else {
          return false;
        }
      });
    };
    static HasEntry(xs, k, v) {
      return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((xs).length)), false, function (_exists_var_0) {
        let _0_i = _exists_var_0;
        if (_System.nat._Is(_0_i)) {
          return ((_0_i).isLessThan(new BigNumber((xs).length))) && ((_dafny.areEqual(((xs)[_0_i]).dtor_key, k)) && (_dafny.areEqual(((xs)[_0_i]).dtor_value, v)));
        } else {
          return false;
        }
      });
    };
    static MissingAnyKey(req, decl) {
      return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((req).length)), false, function (_exists_var_0) {
        let _0_i = _exists_var_0;
        if (_System.nat._Is(_0_i)) {
          return ((_0_i).isLessThan(new BigNumber((req).length))) && (!(_module.__default.HasKey(decl, ((req)[_0_i]).dtor_key)));
        } else {
          return false;
        }
      });
    };
    static PreservesObligations(req, decl) {
      return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((req).length)), true, function (_forall_var_0) {
        let _0_i = _forall_var_0;
        if (_System.nat._Is(_0_i)) {
          return !((_0_i).isLessThan(new BigNumber((req).length))) || (_module.__default.HasEntry(decl, ((req)[_0_i]).dtor_key, ((req)[_0_i]).dtor_value));
        } else {
          return true;
        }
      });
    };
    static SummaryMentionsAll(summary, decl) {
      return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((decl).length)), true, function (_forall_var_0) {
        let _0_i = _forall_var_0;
        if (_System.nat._Is(_0_i)) {
          return !((_0_i).isLessThan(new BigNumber((decl).length))) || (_module.__default.ContainsSubstr(summary, ((decl)[_0_i]).dtor_value));
        } else {
          return true;
        }
      });
    };
    static ValidateCompression(title, summary, required, declared) {
      if (!(_module.__default.HasNonSpace(title))) {
        return _module.CompressionVerdict.create_EmptyTitle();
      } else if (!(_module.__default.HasNonSpace(summary))) {
        return _module.CompressionVerdict.create_EmptySummary();
      } else if ((!(_module.__default.ValidObligationList(required))) || (!(_module.__default.ValidObligationList(declared)))) {
        return _module.CompressionVerdict.create_InvalidObligation();
      } else if ((!(_module.__default.UniqueObligationKeys(required))) || (!(_module.__default.UniqueObligationKeys(declared)))) {
        return _module.CompressionVerdict.create_DuplicateObligation();
      } else if (_module.__default.MissingAnyKey(required, declared)) {
        return _module.CompressionVerdict.create_MissingObligation();
      } else if (!(_module.__default.PreservesObligations(required, declared))) {
        return _module.CompressionVerdict.create_MutatedObligation();
      } else if (!(_module.__default.SummaryMentionsAll(summary, declared))) {
        return _module.CompressionVerdict.create_SummaryOmitsObligation();
      } else {
        return _module.CompressionVerdict.create_CompressionAccepted();
      }
    };
    static Cut(s, i) {
      if ((i).isEqualTo(_dafny.ZERO)) {
        return _dafny.ZERO;
      } else {
        return (((s).dtor_roots)[(i).minus(_dafny.ONE)]).dtor_stop;
      }
    };
    static Count(s) {
      return _module.__default.Cut(s, new BigNumber(((s).dtor_roots).length));
    };
    static Valid(s) {
      return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber(((s).dtor_roots).length)), true, function (_forall_var_0) {
        let _0_i = _forall_var_0;
        if (_System.nat._Is(_0_i)) {
          return !((_0_i).isLessThan(new BigNumber(((s).dtor_roots).length))) || ((((_module.__default.Cut(s, _0_i)).isLessThan(_module.__default.Cut(s, (_0_i).plus(_dafny.ONE)))) && (((((s).dtor_roots)[_0_i]).dtor_tag).isLessThanOrEqualTo((s).dtor_rev))) && (!(((((s).dtor_roots)[_0_i]).dtor_tag).isEqualTo(_dafny.ZERO)) || ((_module.__default.Cut(s, (_0_i).plus(_dafny.ONE))).isEqualTo((_module.__default.Cut(s, _0_i)).plus(_dafny.ONE)))));
        } else {
          return true;
        }
      });
    };
    static Closed(pairs, a, b) {
      let _pat_let_tv0 = a;
      let _pat_let_tv1 = b;
      let _pat_let_tv2 = a;
      let _pat_let_tv3 = b;
      return _dafny.Quantifier(_dafny.IntegerRange(_dafny.ZERO, new BigNumber((pairs).length)), true, function (_forall_var_0) {
        let _0_k = _forall_var_0;
        if (_System.nat._Is(_0_k)) {
          return !((_0_k).isLessThan(new BigNumber((pairs).length))) || (function (_pat_let2_0) {
            return function (_1_p) {
              return (((_pat_let_tv0).isLessThanOrEqualTo((_1_p)[0])) && (((_1_p)[0]).isLessThan(_pat_let_tv1))) === (((_pat_let_tv2).isLessThanOrEqualTo((_1_p)[1])) && (((_1_p)[1]).isLessThan(_pat_let_tv3)));
            }(_pat_let2_0);
          }((pairs)[_0_k]));
        } else {
          return true;
        }
      });
    };
    static Current(base, revision) {
      return (base).isEqualTo(revision);
    };
    static Accept(s, e) {
      return (!((e).is_Fold)) || (((((_module.__default.Current((e).dtor_base, (s).dtor_rev)) && ((((e).dtor_l).isLessThan((e).dtor_r)) && (((e).dtor_r).isLessThanOrEqualTo(new BigNumber(((s).dtor_roots).length))))) && (((((e).dtor_l).plus(_dafny.ONE)).isLessThan((e).dtor_r)) || (((((s).dtor_roots)[(e).dtor_l]).dtor_tag).isEqualTo(_dafny.ZERO)))) && ((_module.__default.Cut(s, (e).dtor_r)).isLessThanOrEqualTo((e).dtor_limit))) && (_module.__default.Closed((e).dtor_pairs, _module.__default.Cut(s, (e).dtor_l), _module.__default.Cut(s, (e).dtor_r))));
    };
    static Step(s, e) {
      let _0_v = ((s).dtor_rev).plus(_dafny.ONE);
      let _1_xs = (s).dtor_roots;
      let _source0 = e;
      {
        if (_source0.is_Push) {
          return _module.State.create_State(_0_v, _dafny.Seq.Concat(_1_xs, _dafny.Seq.of(_module.Root.create_Root((_module.__default.Count(s)).plus(_dafny.ONE), _dafny.ZERO))));
        }
      }
      {
        if (_source0.is_Invalidate) {
          return _module.State.create_State(_0_v, _1_xs);
        }
      }
      {
        let _2_l = (_source0).l;
        let _3_r = (_source0).r;
        if (!(_module.__default.Accept(s, e))) {
          return s;
        } else {
          return _module.State.create_State(_0_v, _dafny.Seq.Concat(_dafny.Seq.Concat((_1_xs).slice(0, _2_l), _dafny.Seq.of(_module.Root.create_Root(_module.__default.Cut(s, _3_r), _0_v))), (_1_xs).slice(_3_r)));
        }
      }
    };
    static Replay(s, log) {
      TAIL_CALL_START: while (true) {
        if ((new BigNumber((log).length)).isEqualTo(_dafny.ZERO)) {
          return s;
        } else {
          let _in0 = _module.__default.Step(s, (log)[_dafny.ZERO]);
          let _in1 = (log).slice(_dafny.ONE);
          s = _in0;
          log = _in1;
          continue TAIL_CALL_START;
        }
      }
    };
    static get Empty() {
      return _module.State.create_State(_dafny.ZERO, _dafny.Seq.of());
    };
  };

  $module.Span = class Span {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Span(lo, hi) {
      let $dt = new Span(0);
      $dt.lo = lo;
      $dt.hi = hi;
      return $dt;
    }
    get is_Span() { return this.$tag === 0; }
    get dtor_lo() { return this.lo; }
    get dtor_hi() { return this.hi; }
    toString() {
      if (this.$tag === 0) {
        return "Span.Span" + "(" + _dafny.toString(this.lo) + ", " + _dafny.toString(this.hi) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0 && _dafny.areEqual(this.lo, other.lo) && _dafny.areEqual(this.hi, other.hi);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Span.create_Span(_dafny.ZERO, _dafny.ZERO);
    }
    static Rtd() {
      return class {
        static get Default() {
          return Span.Default();
        }
      };
    }
  }

  $module.Action = class Action {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Pass() {
      let $dt = new Action(0);
      return $dt;
    }
    static create_Hide() {
      let $dt = new Action(1);
      return $dt;
    }
    static create_Show(slot) {
      let $dt = new Action(2);
      $dt.slot = slot;
      return $dt;
    }
    get is_Pass() { return this.$tag === 0; }
    get is_Hide() { return this.$tag === 1; }
    get is_Show() { return this.$tag === 2; }
    get dtor_slot() { return this.slot; }
    toString() {
      if (this.$tag === 0) {
        return "Action.Pass";
      } else if (this.$tag === 1) {
        return "Action.Hide";
      } else if (this.$tag === 2) {
        return "Action.Show" + "(" + _dafny.toString(this.slot) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1;
      } else if (this.$tag === 2) {
        return other.$tag === 2 && _dafny.areEqual(this.slot, other.slot);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Action.create_Pass();
    }
    static Rtd() {
      return class {
        static get Default() {
          return Action.Default();
        }
      };
    }
  }

  $module.View = class View {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Hidden() {
      let $dt = new View(0);
      return $dt;
    }
    static create_Visible(body) {
      let $dt = new View(1);
      $dt.body = body;
      return $dt;
    }
    get is_Hidden() { return this.$tag === 0; }
    get is_Visible() { return this.$tag === 1; }
    get dtor_body() { return this.body; }
    toString() {
      if (this.$tag === 0) {
        return "View.Hidden";
      } else if (this.$tag === 1) {
        return "View.Visible" + "(" + _dafny.toString(this.body) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1 && _dafny.areEqual(this.body, other.body);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.View.create_Hidden();
    }
    static Rtd() {
      return class {
        static get Default() {
          return View.Default();
        }
      };
    }
  }

  $module.Trigger = class Trigger {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Quiet() {
      let $dt = new Trigger(0);
      return $dt;
    }
    static create_Soft() {
      let $dt = new Trigger(1);
      return $dt;
    }
    static create_Iteration() {
      let $dt = new Trigger(2);
      return $dt;
    }
    static create_Critical() {
      let $dt = new Trigger(3);
      return $dt;
    }
    get is_Quiet() { return this.$tag === 0; }
    get is_Soft() { return this.$tag === 1; }
    get is_Iteration() { return this.$tag === 2; }
    get is_Critical() { return this.$tag === 3; }
    static get AllSingletonConstructors() {
      return this.AllSingletonConstructors_();
    }
    static *AllSingletonConstructors_() {
      yield Trigger.create_Quiet();
      yield Trigger.create_Soft();
      yield Trigger.create_Iteration();
      yield Trigger.create_Critical();
    }
    toString() {
      if (this.$tag === 0) {
        return "Trigger.Quiet";
      } else if (this.$tag === 1) {
        return "Trigger.Soft";
      } else if (this.$tag === 2) {
        return "Trigger.Iteration";
      } else if (this.$tag === 3) {
        return "Trigger.Critical";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1;
      } else if (this.$tag === 2) {
        return other.$tag === 2;
      } else if (this.$tag === 3) {
        return other.$tag === 3;
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Trigger.create_Quiet();
    }
    static Rtd() {
      return class {
        static get Default() {
          return Trigger.Default();
        }
      };
    }
  }

  $module.Delivery = class Delivery {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Delivery(seen, emit) {
      let $dt = new Delivery(0);
      $dt.seen = seen;
      $dt.emit = emit;
      return $dt;
    }
    get is_Delivery() { return this.$tag === 0; }
    get dtor_seen() { return this.seen; }
    get dtor_emit() { return this.emit; }
    toString() {
      if (this.$tag === 0) {
        return "Delivery.Delivery" + "(" + _dafny.toString(this.seen) + ", " + _dafny.toString(this.emit) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0 && this.seen === other.seen && this.emit === other.emit;
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Delivery.create_Delivery(false, false);
    }
    static Rtd() {
      return class {
        static get Default() {
          return Delivery.Default();
        }
      };
    }
  }

  $module.Decision = class Decision {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Reject() {
      let $dt = new Decision(0);
      return $dt;
    }
    static create_Permit(span) {
      let $dt = new Decision(1);
      $dt.span = span;
      return $dt;
    }
    get is_Reject() { return this.$tag === 0; }
    get is_Permit() { return this.$tag === 1; }
    get dtor_span() { return this.span; }
    toString() {
      if (this.$tag === 0) {
        return "Decision.Reject";
      } else if (this.$tag === 1) {
        return "Decision.Permit" + "(" + _dafny.toString(this.span) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1 && _dafny.areEqual(this.span, other.span);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Decision.create_Reject();
    }
    static Rtd() {
      return class {
        static get Default() {
          return Decision.Default();
        }
      };
    }
  }

  $module.Ticket = class Ticket {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Denied() {
      let $dt = new Ticket(0);
      return $dt;
    }
    static create_Granted(coverage, children) {
      let $dt = new Ticket(1);
      $dt.coverage = coverage;
      $dt.children = children;
      return $dt;
    }
    get is_Denied() { return this.$tag === 0; }
    get is_Granted() { return this.$tag === 1; }
    get dtor_coverage() { return this.coverage; }
    get dtor_children() { return this.children; }
    toString() {
      if (this.$tag === 0) {
        return "Ticket.Denied";
      } else if (this.$tag === 1) {
        return "Ticket.Granted" + "(" + _dafny.toString(this.coverage) + ", " + _dafny.toString(this.children) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1 && _dafny.areEqual(this.coverage, other.coverage) && _dafny.areEqual(this.children, other.children);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Ticket.create_Denied();
    }
    static Rtd() {
      return class {
        static get Default() {
          return Ticket.Default();
        }
      };
    }
  }

  $module.Mark = class Mark {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Ready() {
      let $dt = new Mark(0);
      return $dt;
    }
    static create_Waiting() {
      let $dt = new Mark(1);
      return $dt;
    }
    static create_Base(tokens, age) {
      let $dt = new Mark(2);
      $dt.tokens = tokens;
      $dt.age = age;
      return $dt;
    }
    get is_Ready() { return this.$tag === 0; }
    get is_Waiting() { return this.$tag === 1; }
    get is_Base() { return this.$tag === 2; }
    get dtor_tokens() { return this.tokens; }
    get dtor_age() { return this.age; }
    toString() {
      if (this.$tag === 0) {
        return "Mark.Ready";
      } else if (this.$tag === 1) {
        return "Mark.Waiting";
      } else if (this.$tag === 2) {
        return "Mark.Base" + "(" + _dafny.toString(this.tokens) + ", " + _dafny.toString(this.age) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1;
      } else if (this.$tag === 2) {
        return other.$tag === 2 && _dafny.areEqual(this.tokens, other.tokens) && _dafny.areEqual(this.age, other.age);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Mark.create_Ready();
    }
    static Rtd() {
      return class {
        static get Default() {
          return Mark.Default();
        }
      };
    }
  }

  $module.Fact = class Fact {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Folded() {
      let $dt = new Fact(0);
      return $dt;
    }
    static create_Sample(tokens) {
      let $dt = new Fact(1);
      $dt.tokens = tokens;
      return $dt;
    }
    static create_Sent(raw) {
      let $dt = new Fact(2);
      $dt.raw = raw;
      return $dt;
    }
    get is_Folded() { return this.$tag === 0; }
    get is_Sample() { return this.$tag === 1; }
    get is_Sent() { return this.$tag === 2; }
    get dtor_tokens() { return this.tokens; }
    get dtor_raw() { return this.raw; }
    toString() {
      if (this.$tag === 0) {
        return "Fact.Folded";
      } else if (this.$tag === 1) {
        return "Fact.Sample" + "(" + _dafny.toString(this.tokens) + ")";
      } else if (this.$tag === 2) {
        return "Fact.Sent" + "(" + _dafny.toString(this.raw) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1 && _dafny.areEqual(this.tokens, other.tokens);
      } else if (this.$tag === 2) {
        return other.$tag === 2 && _dafny.areEqual(this.raw, other.raw);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Fact.create_Folded();
    }
    static Rtd() {
      return class {
        static get Default() {
          return Fact.Default();
        }
      };
    }
  }

  $module.Cert = class Cert {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Cert(valid, quality, waitLo, waitHi, nowLo, nowHi, margin) {
      let $dt = new Cert(0);
      $dt.valid = valid;
      $dt.quality = quality;
      $dt.waitLo = waitLo;
      $dt.waitHi = waitHi;
      $dt.nowLo = nowLo;
      $dt.nowHi = nowHi;
      $dt.margin = margin;
      return $dt;
    }
    get is_Cert() { return this.$tag === 0; }
    get dtor_valid() { return this.valid; }
    get dtor_quality() { return this.quality; }
    get dtor_waitLo() { return this.waitLo; }
    get dtor_waitHi() { return this.waitHi; }
    get dtor_nowLo() { return this.nowLo; }
    get dtor_nowHi() { return this.nowHi; }
    get dtor_margin() { return this.margin; }
    toString() {
      if (this.$tag === 0) {
        return "Cert.Cert" + "(" + _dafny.toString(this.valid) + ", " + _dafny.toString(this.quality) + ", " + _dafny.toString(this.waitLo) + ", " + _dafny.toString(this.waitHi) + ", " + _dafny.toString(this.nowLo) + ", " + _dafny.toString(this.nowHi) + ", " + _dafny.toString(this.margin) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0 && this.valid === other.valid && this.quality === other.quality && _dafny.areEqual(this.waitLo, other.waitLo) && _dafny.areEqual(this.waitHi, other.waitHi) && _dafny.areEqual(this.nowLo, other.nowLo) && _dafny.areEqual(this.nowHi, other.nowHi) && _dafny.areEqual(this.margin, other.margin);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Cert.create_Cert(false, false, _dafny.ZERO, _dafny.ZERO, _dafny.ZERO, _dafny.ZERO, _dafny.ZERO);
    }
    static Rtd() {
      return class {
        static get Default() {
          return Cert.Default();
        }
      };
    }
  }

  $module.Verdict = class Verdict {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Positive() {
      let $dt = new Verdict(0);
      return $dt;
    }
    static create_NonPositive() {
      let $dt = new Verdict(1);
      return $dt;
    }
    static create_Unknown() {
      let $dt = new Verdict(2);
      return $dt;
    }
    get is_Positive() { return this.$tag === 0; }
    get is_NonPositive() { return this.$tag === 1; }
    get is_Unknown() { return this.$tag === 2; }
    static get AllSingletonConstructors() {
      return this.AllSingletonConstructors_();
    }
    static *AllSingletonConstructors_() {
      yield Verdict.create_Positive();
      yield Verdict.create_NonPositive();
      yield Verdict.create_Unknown();
    }
    toString() {
      if (this.$tag === 0) {
        return "Verdict.Positive";
      } else if (this.$tag === 1) {
        return "Verdict.NonPositive";
      } else if (this.$tag === 2) {
        return "Verdict.Unknown";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1;
      } else if (this.$tag === 2) {
        return other.$tag === 2;
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Verdict.create_Positive();
    }
    static Rtd() {
      return class {
        static get Default() {
          return Verdict.Default();
        }
      };
    }
  }

  $module.GateReason = class GateReason {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_NoOffer() {
      let $dt = new GateReason(0);
      return $dt;
    }
    static create_Incompatible() {
      let $dt = new GateReason(1);
      return $dt;
    }
    static create_CriticalPass() {
      let $dt = new GateReason(2);
      return $dt;
    }
    static create_Cooldown() {
      let $dt = new GateReason(3);
      return $dt;
    }
    static create_NoClosure() {
      let $dt = new GateReason(4);
      return $dt;
    }
    static create_CertPositive() {
      let $dt = new GateReason(5);
      return $dt;
    }
    static create_CertNonPositive() {
      let $dt = new GateReason(6);
      return $dt;
    }
    static create_CertUnknown() {
      let $dt = new GateReason(7);
      return $dt;
    }
    get is_NoOffer() { return this.$tag === 0; }
    get is_Incompatible() { return this.$tag === 1; }
    get is_CriticalPass() { return this.$tag === 2; }
    get is_Cooldown() { return this.$tag === 3; }
    get is_NoClosure() { return this.$tag === 4; }
    get is_CertPositive() { return this.$tag === 5; }
    get is_CertNonPositive() { return this.$tag === 6; }
    get is_CertUnknown() { return this.$tag === 7; }
    static get AllSingletonConstructors() {
      return this.AllSingletonConstructors_();
    }
    static *AllSingletonConstructors_() {
      yield GateReason.create_NoOffer();
      yield GateReason.create_Incompatible();
      yield GateReason.create_CriticalPass();
      yield GateReason.create_Cooldown();
      yield GateReason.create_NoClosure();
      yield GateReason.create_CertPositive();
      yield GateReason.create_CertNonPositive();
      yield GateReason.create_CertUnknown();
    }
    toString() {
      if (this.$tag === 0) {
        return "GateReason.NoOffer";
      } else if (this.$tag === 1) {
        return "GateReason.Incompatible";
      } else if (this.$tag === 2) {
        return "GateReason.CriticalPass";
      } else if (this.$tag === 3) {
        return "GateReason.Cooldown";
      } else if (this.$tag === 4) {
        return "GateReason.NoClosure";
      } else if (this.$tag === 5) {
        return "GateReason.CertPositive";
      } else if (this.$tag === 6) {
        return "GateReason.CertNonPositive";
      } else if (this.$tag === 7) {
        return "GateReason.CertUnknown";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1;
      } else if (this.$tag === 2) {
        return other.$tag === 2;
      } else if (this.$tag === 3) {
        return other.$tag === 3;
      } else if (this.$tag === 4) {
        return other.$tag === 4;
      } else if (this.$tag === 5) {
        return other.$tag === 5;
      } else if (this.$tag === 6) {
        return other.$tag === 6;
      } else if (this.$tag === 7) {
        return other.$tag === 7;
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.GateReason.create_NoOffer();
    }
    static Rtd() {
      return class {
        static get Default() {
          return GateReason.Default();
        }
      };
    }
  }

  $module.Obligation = class Obligation {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Obligation(key, value) {
      let $dt = new Obligation(0);
      $dt.key = key;
      $dt.value = value;
      return $dt;
    }
    get is_Obligation() { return this.$tag === 0; }
    get dtor_key() { return this.key; }
    get dtor_value() { return this.value; }
    toString() {
      if (this.$tag === 0) {
        return "Obligation.Obligation" + "(" + this.key.toVerbatimString(true) + ", " + this.value.toVerbatimString(true) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0 && _dafny.areEqual(this.key, other.key) && _dafny.areEqual(this.value, other.value);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Obligation.create_Obligation(_dafny.Seq.UnicodeFromString(""), _dafny.Seq.UnicodeFromString(""));
    }
    static Rtd() {
      return class {
        static get Default() {
          return Obligation.Default();
        }
      };
    }
  }

  $module.CompressionVerdict = class CompressionVerdict {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_CompressionAccepted() {
      let $dt = new CompressionVerdict(0);
      return $dt;
    }
    static create_EmptyTitle() {
      let $dt = new CompressionVerdict(1);
      return $dt;
    }
    static create_EmptySummary() {
      let $dt = new CompressionVerdict(2);
      return $dt;
    }
    static create_InvalidObligation() {
      let $dt = new CompressionVerdict(3);
      return $dt;
    }
    static create_DuplicateObligation() {
      let $dt = new CompressionVerdict(4);
      return $dt;
    }
    static create_MissingObligation() {
      let $dt = new CompressionVerdict(5);
      return $dt;
    }
    static create_MutatedObligation() {
      let $dt = new CompressionVerdict(6);
      return $dt;
    }
    static create_SummaryOmitsObligation() {
      let $dt = new CompressionVerdict(7);
      return $dt;
    }
    get is_CompressionAccepted() { return this.$tag === 0; }
    get is_EmptyTitle() { return this.$tag === 1; }
    get is_EmptySummary() { return this.$tag === 2; }
    get is_InvalidObligation() { return this.$tag === 3; }
    get is_DuplicateObligation() { return this.$tag === 4; }
    get is_MissingObligation() { return this.$tag === 5; }
    get is_MutatedObligation() { return this.$tag === 6; }
    get is_SummaryOmitsObligation() { return this.$tag === 7; }
    static get AllSingletonConstructors() {
      return this.AllSingletonConstructors_();
    }
    static *AllSingletonConstructors_() {
      yield CompressionVerdict.create_CompressionAccepted();
      yield CompressionVerdict.create_EmptyTitle();
      yield CompressionVerdict.create_EmptySummary();
      yield CompressionVerdict.create_InvalidObligation();
      yield CompressionVerdict.create_DuplicateObligation();
      yield CompressionVerdict.create_MissingObligation();
      yield CompressionVerdict.create_MutatedObligation();
      yield CompressionVerdict.create_SummaryOmitsObligation();
    }
    toString() {
      if (this.$tag === 0) {
        return "CompressionVerdict.CompressionAccepted";
      } else if (this.$tag === 1) {
        return "CompressionVerdict.EmptyTitle";
      } else if (this.$tag === 2) {
        return "CompressionVerdict.EmptySummary";
      } else if (this.$tag === 3) {
        return "CompressionVerdict.InvalidObligation";
      } else if (this.$tag === 4) {
        return "CompressionVerdict.DuplicateObligation";
      } else if (this.$tag === 5) {
        return "CompressionVerdict.MissingObligation";
      } else if (this.$tag === 6) {
        return "CompressionVerdict.MutatedObligation";
      } else if (this.$tag === 7) {
        return "CompressionVerdict.SummaryOmitsObligation";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1;
      } else if (this.$tag === 2) {
        return other.$tag === 2;
      } else if (this.$tag === 3) {
        return other.$tag === 3;
      } else if (this.$tag === 4) {
        return other.$tag === 4;
      } else if (this.$tag === 5) {
        return other.$tag === 5;
      } else if (this.$tag === 6) {
        return other.$tag === 6;
      } else if (this.$tag === 7) {
        return other.$tag === 7;
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.CompressionVerdict.create_CompressionAccepted();
    }
    static Rtd() {
      return class {
        static get Default() {
          return CompressionVerdict.Default();
        }
      };
    }
  }

  $module.Root = class Root {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Root(stop, tag) {
      let $dt = new Root(0);
      $dt.stop = stop;
      $dt.tag = tag;
      return $dt;
    }
    get is_Root() { return this.$tag === 0; }
    get dtor_stop() { return this.stop; }
    get dtor_tag() { return this.tag; }
    toString() {
      if (this.$tag === 0) {
        return "Root.Root" + "(" + _dafny.toString(this.stop) + ", " + _dafny.toString(this.tag) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0 && _dafny.areEqual(this.stop, other.stop) && _dafny.areEqual(this.tag, other.tag);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Root.create_Root(_dafny.ZERO, _dafny.ZERO);
    }
    static Rtd() {
      return class {
        static get Default() {
          return Root.Default();
        }
      };
    }
  }

  $module.State = class State {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_State(rev, roots) {
      let $dt = new State(0);
      $dt.rev = rev;
      $dt.roots = roots;
      return $dt;
    }
    get is_State() { return this.$tag === 0; }
    get dtor_rev() { return this.rev; }
    get dtor_roots() { return this.roots; }
    toString() {
      if (this.$tag === 0) {
        return "State.State" + "(" + _dafny.toString(this.rev) + ", " + _dafny.toString(this.roots) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0 && _dafny.areEqual(this.rev, other.rev) && _dafny.areEqual(this.roots, other.roots);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.State.create_State(_dafny.ZERO, _dafny.Seq.of());
    }
    static Rtd() {
      return class {
        static get Default() {
          return State.Default();
        }
      };
    }
  }

  $module.Event = class Event {
    constructor(tag) {
      this.$tag = tag;
    }
    static create_Push() {
      let $dt = new Event(0);
      return $dt;
    }
    static create_Invalidate() {
      let $dt = new Event(1);
      return $dt;
    }
    static create_Fold(base, l, r, limit, pairs) {
      let $dt = new Event(2);
      $dt.base = base;
      $dt.l = l;
      $dt.r = r;
      $dt.limit = limit;
      $dt.pairs = pairs;
      return $dt;
    }
    get is_Push() { return this.$tag === 0; }
    get is_Invalidate() { return this.$tag === 1; }
    get is_Fold() { return this.$tag === 2; }
    get dtor_base() { return this.base; }
    get dtor_l() { return this.l; }
    get dtor_r() { return this.r; }
    get dtor_limit() { return this.limit; }
    get dtor_pairs() { return this.pairs; }
    toString() {
      if (this.$tag === 0) {
        return "Event.Push";
      } else if (this.$tag === 1) {
        return "Event.Invalidate";
      } else if (this.$tag === 2) {
        return "Event.Fold" + "(" + _dafny.toString(this.base) + ", " + _dafny.toString(this.l) + ", " + _dafny.toString(this.r) + ", " + _dafny.toString(this.limit) + ", " + _dafny.toString(this.pairs) + ")";
      } else  {
        return "<unexpected>";
      }
    }
    equals(other) {
      if (this === other) {
        return true;
      } else if (this.$tag === 0) {
        return other.$tag === 0;
      } else if (this.$tag === 1) {
        return other.$tag === 1;
      } else if (this.$tag === 2) {
        return other.$tag === 2 && _dafny.areEqual(this.base, other.base) && _dafny.areEqual(this.l, other.l) && _dafny.areEqual(this.r, other.r) && _dafny.areEqual(this.limit, other.limit) && _dafny.areEqual(this.pairs, other.pairs);
      } else  {
        return false; // unexpected
      }
    }
    static Default() {
      return _module.Event.create_Push();
    }
    static Rtd() {
      return class {
        static get Default() {
          return Event.Default();
        }
      };
    }
  }
  return $module;
})(); // end of module _module

module.exports = { ..._module, D: _module.__default, Seq: _dafny.Seq, Tuple: _dafny.Tuple, BigNumber };
