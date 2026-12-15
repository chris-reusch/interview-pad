// What autocomplete knows about each language: its keywords, its built-in names, and the members of the
// standard types and modules that interviews use. Plain text, read by suggest-code.js.
//
// A list of members is `name(parameters):type` or `name:type`, separated by spaces. The type is what it
// gives, if that helps to go on from there; it has no spaces in it. `word(…)` without one gives nothing
// that's worth a suggestion.
//
// `common` has the names that programs use most: they come first among those that fit equally well.
//
// A type's heading is `Name[Parameters]`, then optionally `is Parent[…]` (it has the parent's members
// too) and `of Type` (what a loop over it goes through).
//
// Some types depend on the value or the call, and have a letter or a word for that:
//   T, K, V   the type's own parameters, from its heading
//   Self      the type itself
//   A         the type of the first argument
//   E, F      what a loop over the first, the second argument goes through: `sorted(iterable):list[E]`
//   C         what the first argument gives when it's called: `defaultdict(list)` holds lists
//   G         the type in the call's angle brackets: `parse::<i32>()`, `make_unique<Node>()`
//   unknown   no telling, but there is something in there
//
// test/e2e-suggest.mjs checks every name here against the real languages, in the page.

const PYTHON = {
  keywords: `and as assert async await break case class continue def del elif else except finally for from global if
    import in is lambda match nonlocal not or pass raise return try while with yield`,
  constants: 'True:bool False:bool None',
  functions: `abs(x):A all(iterable):bool any(iterable):bool bin(x):str callable(obj):bool chr(i):str
    classmethod(function) delattr(obj, name) dir(obj):list[str] divmod(a, b):tuple[A,A]
    enumerate(iterable, start=0):Iterator[tuple[int,E]] filter(function, iterable):Iterator[F]
    format(value, spec=''):str getattr(obj, name, default) globals() hasattr(obj, name):bool hash(obj):int hex(x):str
    id(obj):int input(prompt=''):str isinstance(obj, cls):bool issubclass(cls, parent):bool iter(iterable):Iterator[E]
    len(obj):int map(function, *iterables):Iterator max(iterable, *, key=None, default):E
    min(iterable, *, key=None, default):E next(iterator, default):E oct(x):str open(file, mode='r'):TextIO ord(c):int
    pow(base, exp, mod=None):A print(*values, sep=' ', end='\\n') property(fget) repr(obj):str
    reversed(sequence):Iterator[E] round(number, ndigits=None):int setattr(obj, name, value)
    sorted(iterable, *, key=None, reverse=False):list[E] staticmethod(function) sum(iterable, start=0):E super()
    vars(obj) zip(*iterables):Iterator[tuple[E,F]]`,
  // Called, these make one of themselves: list(…) is a list.
  classes: `bool(x) bytearray(source) bytes(source) complex(real, imag) dict(**kwargs) float(x)
    frozenset(iterable):frozenset[E] int(x, base=10) list(iterable):list[E] object() range(start, stop, step=1)
    set(iterable):set[E] slice(start, stop, step) str(obj) tuple(iterable) type(obj) ArithmeticError AssertionError
    AttributeError EOFError Exception ImportError IndexError KeyError KeyboardInterrupt LookupError
    NotImplementedError OverflowError RecursionError RuntimeError StopIteration TimeoutError TypeError ValueError
    ZeroDivisionError`,
  types: {
    'list[T] of T': `append(x) clear() copy():Self count(x):int extend(iterable) index(x):int insert(i, x) pop(i=-1):T
      remove(x) reverse() sort(*, key=None, reverse=False)`,
    'dict[K,V] of K': `clear() copy():Self fromkeys(iterable, value=None) get(key, default=None):V
      items():Iterator[tuple[K,V]] keys():Iterator[K] pop(key, default):V popitem():tuple[K,V]
      setdefault(key, default=None):V update(other) values():Iterator[V]`,
    'defaultdict[K,V] is dict[K,V]': 'default_factory',
    'OrderedDict[K,V] is dict[K,V]': 'move_to_end(key, last=True)',
    'Counter[K] is dict[K,int]': `elements():Iterator[K] most_common(n=None):list[tuple[K,int]] subtract(iterable)
      total():int`,
    'set[T] of T': `add(x) clear() copy():Self difference(*others):Self difference_update(*others) discard(x)
      intersection(*others):Self intersection_update(*others) isdisjoint(other):bool issubset(other):bool
      issuperset(other):bool pop():T remove(x) symmetric_difference(other):Self symmetric_difference_update(other)
      union(*others):Self update(*others)`,
    'frozenset[T] of T': `copy():Self difference(*others):Self intersection(*others):Self isdisjoint(other):bool
      issubset(other):bool issuperset(other):bool symmetric_difference(other):Self union(*others):Self`,
    'deque[T] of T': `append(x) appendleft(x) clear() copy():Self count(x):int extend(iterable) extendleft(iterable)
      index(x):int insert(i, x) maxlen:int pop():T popleft():T remove(x) reverse() rotate(n=1)`,
    tuple: 'count(x):int index(x):int',
    'str of str': `capitalize():str casefold():str center(width, fillchar):str count(sub):int encode():bytes
      endswith(suffix):bool expandtabs(tabsize=8):str find(sub, start, end):int format(*args, **kwargs):str
      format_map(mapping):str index(sub, start, end):int isalnum():bool isalpha():bool isascii():bool isdecimal():bool
      isdigit():bool isidentifier():bool islower():bool isnumeric():bool isprintable():bool isspace():bool
      istitle():bool isupper():bool join(iterable):str ljust(width, fillchar):str lower():str lstrip(chars=None):str
      maketrans(x, y, z) partition(sep):tuple[str,str,str] removeprefix(prefix):str removesuffix(suffix):str
      replace(old, new, count=-1):str rfind(sub, start, end):int rindex(sub, start, end):int
      rjust(width, fillchar):str rpartition(sep):tuple[str,str,str] rsplit(sep=None, maxsplit=-1):list[str]
      rstrip(chars=None):str split(sep=None, maxsplit=-1):list[str] splitlines(keepends=False):list[str]
      startswith(prefix):bool strip(chars=None):str swapcase():str title():str translate(table):str upper():str
      zfill(width):str`,
    'bytes of int': 'decode():str hex():str split(sep=None):list[bytes] startswith(prefix):bool strip():bytes',
    int: `as_integer_ratio():tuple[int,int] bit_count():int bit_length():int from_bytes(bytes):int is_integer():bool
      to_bytes():bytes`,
    float: 'as_integer_ratio():tuple[int,int] fromhex(string):float hex():str is_integer():bool',
    'TextIO of str': `close() flush() read(size=-1):str readline():str readlines():list[str] seek(offset) tell():int
      write(s):int writelines(lines)`,
    Match: `end(group=0):int expand(template):str group(*groups):str groupdict():dict[str,str] groups():tuple[str,str]
      span(group=0):tuple[int,int] start(group=0):int string:str`,
    Pattern: `findall(string):list[str] finditer(string):Iterator[Match] flags:int fullmatch(string):Match
      match(string):Match pattern:str search(string):Match split(string, maxsplit=0):list[str]
      sub(repl, string, count=0):str subn(repl, string):tuple[str,int]`,
    Exception: 'add_note(note) args:tuple with_traceback(tb)',
    // Anything a loop can go through, without members of its own: what map(…) and .items() give.
    'Iterator[T] of T': '',
    'range of int': 'count(x):int index(x):int start:int step:int stop:int',
  },
  // The names hints go by for the same thing, and the ones that only wrap a type.
  common: `append def dict elif else enumerate for get heappop heappush if in int items join keys len list lower max min not
    pop popleft print range return set sort sorted split str strip sum values while zip add`,
  aliases: `List=list Dict=dict Set=set FrozenSet=frozenset Tuple=tuple Deque=deque DefaultDict=defaultdict Text=str
    Iterable=Iterator Generator=Iterator Collection=Iterator Sequence=Iterator MutableSequence=list Mapping=dict
    MutableMapping=dict AbstractSet=frozenset ChainMap=dict ArithmeticError=Exception AssertionError=Exception
    AttributeError=Exception EOFError=Exception ImportError=Exception IndexError=Exception KeyError=Exception
    KeyboardInterrupt=Exception LookupError=Exception NotImplementedError=Exception OverflowError=Exception
    RecursionError=Exception RuntimeError=Exception StopIteration=Exception TimeoutError=Exception TypeError=Exception
    ValueError=Exception ZeroDivisionError=Exception`,
  wrappers: 'Optional Union Final ClassVar Annotated Required NotRequired',
  modules: {
    abc: 'ABC abstractmethod(function)',
    bisect: `bisect(a, x, lo=0, hi=None, *, key=None):int bisect_left(a, x, lo=0, hi=None, *, key=None):int
      bisect_right(a, x, lo=0, hi=None, *, key=None):int insort(a, x, lo=0, hi=None, *, key=None)
      insort_left(a, x, lo=0, hi=None, *, key=None) insort_right(a, x, lo=0, hi=None, *, key=None)`,
    collections: `ChainMap(*maps):dict Counter(iterable):Counter[E] OrderedDict(items):OrderedDict
      defaultdict(default_factory):defaultdict[unknown,C] deque(iterable=(), maxlen=None):deque[E]
      namedtuple(typename, field_names)`,
    copy: 'copy(x):A deepcopy(x):A',
    dataclasses: `asdict(obj):dict astuple(obj):tuple dataclass(*, frozen=False, order=False)
      field(*, default, default_factory) fields(cls) replace(obj, **changes):A`,
    datetime: `date(year, month, day) datetime(year, month, day) time(hour, minute) timedelta(days=0, seconds=0)
      timezone(offset)`,
    enum: 'Enum Flag IntEnum IntFlag StrEnum auto() unique(cls)',
    functools: `cache(function) cached_property(function) cmp_to_key(function) lru_cache(maxsize=128)
      partial(function, *args) reduce(function, iterable, initial):F singledispatch(function) total_ordering(cls)
      wraps(wrapped)`,
    heapq: `heapify(x) heappop(heap):E heappush(heap, item) heappushpop(heap, item):E heapreplace(heap, item):E
      merge(*iterables, key=None, reverse=False):Iterator[E] nlargest(n, iterable, key=None):list[F]
      nsmallest(n, iterable, key=None):list[F] heapify_max(x) heappop_max(heap):E heappush_max(heap, item)
      heappushpop_max(heap, item):E heapreplace_max(heap, item):E`,
    io: "BytesIO(initial=b'') StringIO(initial=''):TextIO",
    itertools: `accumulate(iterable, func=None):Iterator[E] batched(iterable, n):Iterator[tuple[E,E]]
      chain(*iterables):Iterator[E] combinations(iterable, r):Iterator[tuple[E,E]]
      combinations_with_replacement(iterable, r):Iterator[tuple[E,E]] compress(data, selectors):Iterator[E]
      count(start=0, step=1):Iterator[int] cycle(iterable):Iterator[E] dropwhile(predicate, iterable):Iterator[F]
      filterfalse(function, iterable):Iterator[F] groupby(iterable, key=None):Iterator[tuple[E,Iterator[E]]]
      islice(iterable, stop):Iterator[E] pairwise(iterable):Iterator[tuple[E,E]]
      permutations(iterable, r=None):Iterator[tuple[E,E]] product(*iterables, repeat=1):Iterator[tuple[E,F]]
      repeat(object, times):Iterator[A] starmap(function, iterable):Iterator
      takewhile(predicate, iterable):Iterator[F] tee(iterable, n=2)
      zip_longest(*iterables, fillvalue=None):Iterator[tuple[E,F]]`,
    json: 'JSONDecodeError dump(obj, fp) dumps(obj, indent=None):str load(fp) loads(s)',
    math: `acos(x):float asin(x):float atan(x):float atan2(y, x):float cbrt(x):float ceil(x):int comb(n, k):int
      copysign(x, y):float cos(x):float degrees(x):float dist(p, q):float e:float exp(x):float fabs(x):float
      factorial(n):int floor(x):int fmod(x, y):float fsum(iterable):float gcd(*integers):int hypot(*coordinates):float
      inf:float isclose(a, b):bool isfinite(x):bool isinf(x):bool isnan(x):bool isqrt(n):int lcm(*integers):int
      log(x, base):float log10(x):float log2(x):float modf(x):tuple[float,float] nan:float perm(n, k=None):int
      pi:float pow(x, y):float prod(iterable, start=1):E radians(x):float sin(x):float sqrt(x):float sumprod(p, q)
      tan(x):float tau:float trunc(x):int`,
    operator: `add(a, b):A and_(a, b):A attrgetter(*attrs) contains(a, b):bool eq(a, b):bool floordiv(a, b):A
      ge(a, b):bool gt(a, b):bool itemgetter(*items) le(a, b):bool lt(a, b):bool methodcaller(name, *args) mod(a, b):A
      mul(a, b):A ne(a, b):bool neg(a):A not_(a):bool or_(a, b):A sub(a, b):A truediv(a, b):float xor(a, b):A`,
    os: 'environ:dict[str,str] getcwd():str linesep:str path sep:str',
    random: `choice(seq):E choices(population, weights=None, k=1):list[E] gauss(mu=0, sigma=1):float randint(a, b):int
      random():float randrange(start, stop, step=1):int sample(population, k):list[E] seed(a=None) shuffle(x)
      uniform(a, b):float`,
    re: `DOTALL IGNORECASE MULTILINE VERBOSE compile(pattern, flags=0):Pattern escape(pattern):str
      findall(pattern, string, flags=0):list[str] finditer(pattern, string, flags=0):Iterator[Match]
      fullmatch(pattern, string, flags=0):Match match(pattern, string, flags=0):Match
      search(pattern, string, flags=0):Match split(pattern, string, maxsplit=0):list[str]
      sub(pattern, repl, string, count=0):str subn(pattern, repl, string, count=0):tuple[str,int]`,
    statistics: `fmean(data):float mean(data) median(data) median_high(data) median_low(data) mode(data):E
      multimode(data):list[E] pstdev(data):float stdev(data):float variance(data)`,
    string: `ascii_letters:str ascii_lowercase:str ascii_uppercase:str capwords(s):str digits:str hexdigits:str
      octdigits:str printable:str punctuation:str whitespace:str`,
    sys: `argv:list[str] exit(status=None) getrecursionlimit():int getsizeof(obj):int maxsize:int
      setrecursionlimit(limit) stderr:TextIO stdin:TextIO stdout:TextIO version:str`,
    time: 'monotonic():float perf_counter():float process_time():float sleep(seconds) time():float',
    typing: `AbstractSet Any Callable ClassVar Collection DefaultDict Deque Dict Final FrozenSet Generator Generic
      Iterable Iterator List Literal Mapping MutableMapping MutableSequence NamedTuple NewType(name, tp) Optional
      Protocol Self Sequence Set Tuple TypeAlias TypeVar(name) TypedDict Union`,
  },
};

const JAVASCRIPT = {
  keywords: `async await break case catch class const continue debugger default delete do else export extends false
    finally for function if import in instanceof let new null of return static super switch this throw true try typeof
    undefined var void while with yield`,
  constants: 'Infinity:number NaN:number',
  functions: `clearInterval(id) clearTimeout(id) isFinite(value):boolean isNaN(value):boolean
    parseFloat(string):number parseInt(string, radix):number queueMicrotask(fn) readline():string require(module)
    setInterval(fn, ms) setTimeout(fn, ms) structuredClone(value):A`,
  classes: `Array(length) BigInt(value) Boolean(value) Date(value) Error(message) Map(entries) Number(value):number
    Object(value) Promise(executor) RangeError(message) RegExp(pattern, flags) Set(values) String(value):string
    Symbol(description) SyntaxError(message) TypeError(message) WeakMap() WeakSet()`,
  types: {
    'Array<T> of T': `at(index):T concat(...items):Self entries():Iterator<Array<T>> every(fn):boolean
      fill(value, start, end):Self filter(fn):Self find(fn):T findIndex(fn):number findLast(fn):T
      findLastIndex(fn):number flat(depth=1):Array flatMap(fn):Array forEach(fn) includes(item):boolean
      indexOf(item):number join(separator):string keys():Iterator<number> lastIndexOf(item):number length:number
      map(fn):Array pop():T push(...items):number reduce(fn, initial) reduceRight(fn, initial) reverse():Self
      shift():T slice(start, end):Self some(fn):boolean sort(compare):Self splice(start, deleteCount, ...items):Self
      toReversed():Self toSorted(compare):Self toSpliced(start, deleteCount, ...items):Self unshift(...items):number
      values():Iterator<T> with(index, value):Self`,
    'string of string': `at(index):string charAt(index):string charCodeAt(index):number codePointAt(index):number
      concat(...strings):string endsWith(search):boolean includes(search):boolean indexOf(search):number
      lastIndexOf(search):number length:number localeCompare(other):number match(regexp):Array<string>
      matchAll(regexp):Iterator normalize():string padEnd(length, fill):string padStart(length, fill):string
      repeat(count):string replace(pattern, replacement):string replaceAll(pattern, replacement):string
      search(regexp):number slice(start, end):string split(separator):Array<string> startsWith(search):boolean
      substring(start, end):string toLowerCase():string toUpperCase():string trim():string trimEnd():string
      trimStart():string`,
    number: `toExponential(digits):string toFixed(digits):string toLocaleString():string toPrecision(digits):string
      toString(radix=10):string`,
    'Map<K,V> of Array<K,V>': `clear() delete(key):boolean entries():Iterator<Array<K,V>> forEach(fn) get(key):V
      has(key):boolean keys():Iterator<K> set(key, value):Self size:number values():Iterator<V>`,
    'Set<T> of T': `add(value):Self clear() delete(value):boolean difference(other):Self entries():Iterator
      forEach(fn) has(value):boolean intersection(other):Self isDisjointFrom(other):boolean isSubsetOf(other):boolean
      isSupersetOf(other):boolean keys():Iterator<T> size:number symmetricDifference(other):Self union(other):Self
      values():Iterator<T>`,
    'WeakMap<K,V>': 'delete(key):boolean get(key):V has(key):boolean set(key, value)',
    WeakSet: 'add(value) delete(value):boolean has(value):boolean',
    'Iterator<T> of T': 'next()',
    Promise: 'catch(onRejected):Promise finally(fn):Promise then(onFulfilled, onRejected):Promise',
    RegExp: 'exec(string):Array<string> flags:string lastIndex:number source:string test(string):boolean',
    Date: `getDate():number getDay():number getFullYear():number getHours():number getMinutes():number
      getMonth():number getSeconds():number getTime():number toISOString():string toLocaleDateString():string
      toLocaleTimeString():string`,
    Error: 'cause message:string name:string stack:string',
    Function: 'apply(thisArg, args) bind(thisArg, ...args):Function call(thisArg, ...args) length:number name:string',
  },
  common: `add console const entries filter floor for forEach function get has if includes join keys length let log map Map
    max min parseInt pop push reduce return set Set shift slice sort split toString values while`,
  aliases: 'String=string Number=number TypeError=Error RangeError=Error SyntaxError=Error',
  wrappers: '',
  // Members of the names themselves: Math.max, Object.keys, Array.from.
  modules: {
    Array: 'from(iterable, fn):Array<E> isArray(value):boolean of(...items):Array<A>',
    BigInt: 'asIntN(bits, value) asUintN(bits, value)',
    Date: 'UTC(year, month):number now():number parse(string):number',
    JSON: 'parse(text) stringify(value, replacer, space):string',
    Map: 'groupBy(items, fn):Map',
    Math: `E:number LN10:number LN2:number LOG10E:number LOG2E:number PI:number SQRT1_2:number SQRT2:number
      abs(x):number acos(x):number asin(x):number atan(x):number atan2(y, x):number cbrt(x):number ceil(x):number
      clz32(x):number cos(x):number exp(x):number floor(x):number fround(x):number hypot(...values):number
      imul(a, b):number log(x):number log10(x):number log2(x):number max(...values):number min(...values):number
      pow(base, exponent):number random():number round(x):number sign(x):number sin(x):number sqrt(x):number
      tan(x):number trunc(x):number`,
    Number: `EPSILON:number MAX_SAFE_INTEGER:number MAX_VALUE:number MIN_SAFE_INTEGER:number MIN_VALUE:number
      NEGATIVE_INFINITY:number NaN:number POSITIVE_INFINITY:number isFinite(value):boolean isInteger(value):boolean
      isNaN(value):boolean isSafeInteger(value):boolean parseFloat(string):number parseInt(string, radix):number`,
    Object: `assign(target, ...sources):A create(proto) defineProperty(obj, key, descriptor):A
      entries(obj):Array<Array<string,unknown>> freeze(obj):A fromEntries(entries)
      getOwnPropertyNames(obj):Array<string> getPrototypeOf(obj) groupBy(items, fn) hasOwn(obj, key):boolean
      is(a, b):boolean isFrozen(obj):boolean keys(obj):Array<string> seal(obj):A setPrototypeOf(obj, proto)
      values(obj):Array`,
    Promise: `all(promises):Promise allSettled(promises):Promise any(promises):Promise race(promises):Promise
      reject(reason):Promise resolve(value):Promise withResolvers()`,
    String: 'fromCharCode(...codes):string fromCodePoint(...codes):string raw(strings, ...values):string',
    Symbol: 'asyncIterator for(key) iterator',
    console: `assert(condition, ...values) count(label) debug(...values) dir(obj) error(...values) group(label)
      groupEnd() info(...values) log(...values) table(rows) time(label) timeEnd(label) trace() warn(...values)`,
    process: 'argv:Array<string> env exit(code) stdin stdout',
  },
};

const RUST_INT = 'MAX MIN BITS from_str_radix(src, radix)';
const RUST_FLOAT = 'EPSILON INFINITY MAX MIN MIN_POSITIVE NAN NEG_INFINITY';
const RUST_MAP = `clear() contains_key(&key):bool entry(key):Entry<K,V> extend(iter) get(&key):Option<V>
  get_mut(&key):Option<V> insert(key, value):Option<V> into_iter():Iter<(K,V)> into_keys():Iter<K>
  into_values():Iter<V> is_empty():bool iter():Iter<(K,V)> iter_mut():Iter<(K,V)> keys():Iter<K> len():usize
  remove(&key):Option<V> retain(|k, v| …) values():Iter<V> values_mut():Iter<V>`;
const RUST_SET = `clear() contains(&value):bool difference(&other):Iter<T> extend(iter) insert(value):bool
  intersection(&other):Iter<T> into_iter():Iter<T> is_disjoint(&other):bool is_empty():bool is_subset(&other):bool
  is_superset(&other):bool iter():Iter<T> len():usize remove(&value):bool retain(|x| …)
  symmetric_difference(&other):Iter<T> union(&other):Iter<T>`;

const RUST = {
  keywords: `as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod
    move mut pub ref return self Self static struct super trait true type unsafe use where while`,
  constants: 'None:Option',
  functions: 'Some(value):Option<A> Ok(value):Result<A> Err(error):Result drop(value)',
  classes: `Box Clone Copy Debug Default Drop Eq Fn FnMut FnOnce From Into IntoIterator Iterator Option Ord PartialEq
    PartialOrd Result String ToString Vec bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize`,
  macros: `assert!(condition) assert_eq!(left, right) assert_ne!(left, right) dbg!(value) debug_assert!(condition)
    eprint!("…", …) eprintln!("…", …) format!("…", …):String matches!(value, pattern):bool panic!("…", …)
    print!("…", …) println!("…", …) todo!() unimplemented!() unreachable!() vec![…]:Vec<A> write!(f, "…", …)
    writeln!(f, "…", …)`,
  types: {
    'slice<T> of T': `binary_search(&x):Result<usize,usize> binary_search_by(|x| …):Result<usize,usize>
      chunks(size):Iter<slice<T>> concat() contains(&x):bool ends_with(&slice):bool fill(value)
      first():Option<T> first_mut():Option<T> get(i):Option<T> get_mut(i):Option<T> into_iter():Iter<T>
      is_empty():bool iter():Iter<T> iter_mut():Iter<T> join(separator):String last():Option<T> last_mut():Option<T>
      len():usize partition_point(|x| …):usize reverse() rotate_left(n) rotate_right(n) sort() sort_by(|a, b| …)
      sort_by_key(|x| …) sort_unstable() sort_unstable_by(|a, b| …) sort_unstable_by_key(|x| …)
      split_at(mid):(slice<T>,slice<T>) split_first():Option<(T,slice<T>)> split_last():Option<(T,slice<T>)>
      starts_with(&slice):bool swap(i, j) to_vec():Vec<T> windows(size):Iter<slice<T>>`,
    'Vec<T> is slice<T>': `append(&mut other) clear() clone():Self dedup() dedup_by_key(|x| …) drain(range):Iter<T>
      extend(iter) extend_from_slice(&slice) insert(i, value) pop():Option<T> push(value) remove(i):T
      reserve(additional) resize(len, value) retain(|x| …) split_off(at):Vec<T> swap_remove(i):T truncate(len)`,
    str: `as_bytes():slice<u8> bytes():Iter<u8> char_indices():Iter<(usize,char)> chars():Iter<char>
      contains(pattern):bool ends_with(pattern):bool eq_ignore_ascii_case(&other):bool find(pattern):Option<usize>
      is_empty():bool len():usize lines():Iter<str> matches(pattern):Iter<str> parse():Result<G> repeat(n):String
      replace(from, to):String rfind(pattern):Option<usize> rsplit(pattern):Iter<str> split(pattern):Iter<str>
      split_at(mid):(str,str) split_once(delimiter):Option<(str,str)> split_whitespace():Iter<str>
      starts_with(pattern):bool strip_prefix(prefix):Option<str> strip_suffix(suffix):Option<str>
      to_ascii_lowercase():String to_ascii_uppercase():String to_lowercase():String to_owned():String
      to_string():String to_uppercase():String trim():str trim_end():str trim_end_matches(pattern):str
      trim_start():str trim_start_matches(pattern):str`,
    'String is str': `as_str():str clear() clone():Self extend(iter) insert(i, ch) insert_str(i, s)
      into_bytes():Vec<u8> pop():Option<char> push(ch) push_str(s) remove(i):char retain(|c| …) truncate(len)`,
    'HashMap<K,V> of (K,V)': `${RUST_MAP} clone():Self`,
    'BTreeMap<K,V> of (K,V)': `${RUST_MAP} clone():Self first_key_value():Option<(K,V)> last_key_value():Option<(K,V)>
      pop_first():Option<(K,V)> pop_last():Option<(K,V)> range(range):Iter<(K,V)>`,
    'HashSet<T> of T': `${RUST_SET} clone():Self`,
    'BTreeSet<T> of T': `${RUST_SET} clone():Self first():Option<T> last():Option<T> pop_first():Option<T>
      pop_last():Option<T> range(range):Iter<T>`,
    'VecDeque<T> of T': `back():Option<T> back_mut():Option<T> clear() clone():Self contains(&x):bool
      drain(range):Iter<T> extend(iter) front():Option<T> front_mut():Option<T> get(i):Option<T> get_mut(i):Option<T>
      insert(i, value) into_iter():Iter<T> is_empty():bool iter():Iter<T> iter_mut():Iter<T> len():usize
      make_contiguous():slice<T> pop_back():Option<T> pop_front():Option<T> push_back(value) push_front(value)
      remove(i):Option<T> retain(|x| …) rotate_left(n) rotate_right(n) swap(i, j) truncate(len)`,
    'BinaryHeap<T> of T': `clear() clone():Self extend(iter) into_iter():Iter<T> into_sorted_vec():Vec<T>
      into_vec():Vec<T> is_empty():bool iter():Iter<T> len():usize peek():Option<T> pop():Option<T> push(item)`,
    'Option<T> of T': `and_then(|x| …):Option as_deref():Option<T> as_mut():Option<T> as_ref():Option<T> clone():Self
      cloned():Option<T> copied():Option<T> expect(message):T filter(|x| …):Option<T> flatten():T
      get_or_insert_with(|| …):T insert(value):T is_none():bool is_some():bool is_some_and(|x| …):bool iter():Iter<T>
      map(|x| …):Option map_or(default, |x| …) map_or_else(|| …, |x| …) ok_or(error):Result<T>
      ok_or_else(|| …):Result<T> or(other):Option<T> or_else(|| …):Option<T> replace(value):Option<T> take():Option<T>
      unwrap():T unwrap_or(default):T unwrap_or_default():T unwrap_or_else(|| …):T zip(other):Option`,
    'Result<T,E> of T': `and_then(|x| …):Result as_ref():Result<T,E> clone():Self err():Option<E> expect(message):T
      is_err():bool is_ok():bool map(|x| …):Result map_err(|e| …):Result<T> map_or(default, |x| …) ok():Option<T>
      or_else(|e| …):Result<T> unwrap():T unwrap_err():E unwrap_or(default):T unwrap_or_default():T
      unwrap_or_else(|e| …):T`,
    'Iter<T> of T': `all(|x| …):bool any(|x| …):bool by_ref():Iter<T> chain(other):Iter<T> cloned():Iter<T>
      collect():G copied():Iter<T> count():usize cycle():Iter<T> enumerate():Iter<(usize,T)> filter(|x| …):Iter<T>
      filter_map(|x| …):Iter find(|x| …):Option<T> find_map(|x| …):Option flat_map(|x| …):Iter flatten():Iter
      fold(init, |acc, x| …) for_each(|x| …) inspect(|x| …):Iter<T> last():Option<T> map(|x| …):Iter
      map_while(|x| …):Iter max():Option<T> max_by(|a, b| …):Option<T> max_by_key(|x| …):Option<T> min():Option<T>
      min_by(|a, b| …):Option<T> min_by_key(|x| …):Option<T> next():Option<T> nth(n):Option<T>
      partition(|x| …):(Vec<T>,Vec<T>) peekable():Peekable<T> position(|x| …):Option<usize> product():G
      reduce(|a, b| …):Option<T> rev():Iter<T> scan(state, |st, x| …):Iter skip(n):Iter<T> skip_while(|x| …):Iter<T>
      step_by(n):Iter<T> sum():G take(n):Iter<T> take_while(|x| …):Iter<T> try_fold(init, |acc, x| …) unzip()
      zip(other):Iter`,
    'Peekable<T> is Iter<T>': 'next_if(|x| …):Option<T> next_if_eq(&x):Option<T> peek():Option<T>',
    'Entry<K,V>': 'and_modify(|v| …):Entry<K,V> key():K or_default():V or_insert(default):V or_insert_with(|| …):V',
    char: `eq_ignore_ascii_case(&other):bool is_alphabetic():bool is_alphanumeric():bool is_ascii():bool
      is_ascii_alphabetic():bool is_ascii_alphanumeric():bool is_ascii_digit():bool is_ascii_lowercase():bool
      is_ascii_punctuation():bool is_ascii_uppercase():bool is_digit(radix):bool is_lowercase():bool is_numeric():bool
      is_uppercase():bool is_whitespace():bool len_utf8():usize to_ascii_lowercase():Self to_ascii_uppercase():Self
      to_digit(radix):Option<u32> to_lowercase():Iter<Self> to_string():String to_uppercase():Iter<Self>`,
    i32: `abs():Self abs_diff(other):u32 checked_add(x):Option<Self> checked_div(x):Option<Self>
      checked_mul(x):Option<Self> checked_sub(x):Option<Self> clamp(min, max):Self cmp(&other) count_ones():u32
      div_euclid(x):Self ilog10():u32 ilog2():u32 leading_zeros():u32 max(other):Self min(other):Self
      overflowing_add(x) pow(exp):Self rem_euclid(x):Self saturating_add(x):Self saturating_mul(x):Self
      saturating_sub(x):Self signum():Self to_string():String trailing_zeros():u32 wrapping_add(x):Self
      wrapping_mul(x):Self wrapping_sub(x):Self`,
    u32: `abs_diff(other):Self checked_add(x):Option<Self> checked_div(x):Option<Self> checked_mul(x):Option<Self>
      checked_sub(x):Option<Self> clamp(min, max):Self cmp(&other) count_ones():u32 div_ceil(x):Self ilog10():u32
      ilog2():u32 is_power_of_two():bool leading_zeros():u32 max(other):Self min(other):Self next_power_of_two():Self
      overflowing_add(x) pow(exp):Self rem_euclid(x):Self saturating_add(x):Self saturating_mul(x):Self
      saturating_sub(x):Self to_string():String trailing_zeros():u32 wrapping_add(x):Self wrapping_mul(x):Self
      wrapping_sub(x):Self`,
    f64: `abs():Self atan2(x):Self ceil():Self clamp(min, max):Self cos():Self exp():Self floor():Self fract():Self
      hypot(other):Self is_finite():bool is_infinite():bool is_nan():bool ln():Self log(base):Self log10():Self
      log2():Self max(other):Self min(other):Self partial_cmp(&other) powf(n):Self powi(n):Self round():Self
      signum():Self sin():Self sqrt():Self tan():Self to_string():String total_cmp(&other) trunc():Self`,
    'RefCell<T>': 'borrow():T borrow_mut():T into_inner():T replace(value):T',
    'Cell<T>': 'get():T replace(value):T set(value) take():T',
    Stdin: 'lines():Iter<Result<String>> lock():Stdin read_line(&mut line):Result<usize>',
    Ordering: `is_eq():bool is_ge():bool is_gt():bool is_le():bool is_lt():bool is_ne():bool reverse():Ordering
      then(other):Ordering then_with(|| …):Ordering`,
  },
  common: `as_str chars collect contains contains_key else entry enumerate Err filter fn for get get_mut HashMap
    HashSet if insert into_iter is_empty iter len let map match mut new None Ok or_insert pop println! push remove return
    Some sort String struct to_string unwrap vec! Vec while`,
  aliases: `i8=i32 i16=i32 i64=i32 i128=i32 isize=i32 u8=u32 u16=u32 u64=u32 u128=u32 usize=u32 f32=f64 Iterator=Iter
    IntoIterator=Iter IntoIter=Iter`,
  wrappers: '',
  // These hand on their contents' members: node.borrow() on an Rc<RefCell<Node>>.
  derefs: 'Box Rc Arc Ref RefMut MutexGuard',
  // What comes after `Name::`. The key is the last part of the path.
  modules: {
    Vec: 'from(array):Vec<E> new():Vec with_capacity(capacity):Vec',
    String: `from(s):String from_utf8(bytes):Result<String> from_utf8_lossy(&bytes) new():String
      with_capacity(capacity):String`,
    HashMap: 'from(entries):HashMap new():HashMap with_capacity(capacity):HashMap',
    BTreeMap: 'from(entries):BTreeMap new():BTreeMap',
    HashSet: 'from(values):HashSet<E> new():HashSet with_capacity(capacity):HashSet',
    BTreeSet: 'from(values):BTreeSet<E> new():BTreeSet',
    VecDeque: 'from(values):VecDeque<E> new():VecDeque with_capacity(capacity):VecDeque',
    BinaryHeap: 'from(values):BinaryHeap<E> new():BinaryHeap with_capacity(capacity):BinaryHeap',
    Box: 'new(value):Box<A>',
    Rc: `clone(&rc):A downgrade(&rc) new(value):Rc<A> ptr_eq(&a, &b):bool strong_count(&rc):usize
      try_unwrap(rc):Result`,
    RefCell: 'new(value):RefCell<A>',
    Cell: 'new(value):Cell<A>',
    Ordering: 'Equal:Ordering Greater:Ordering Less:Ordering',
    char: 'MAX from_digit(digit, radix):Option<char> from_u32(code):Option<char>',
    ...Object.fromEntries('i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize'.split(' ').map((t) => [t, RUST_INT])),
    f32: RUST_FLOAT,
    f64: RUST_FLOAT,
    std: 'cell char cmp collections convert env f64 fmt hash io iter mem ops rc str string time vec',
    cell: 'Cell RefCell',
    cmp: 'Ordering Reverse max(a, b):A min(a, b):A',
    collections: 'BTreeMap BTreeSet BinaryHeap HashMap HashSet VecDeque btree_map hash_map',
    fmt: 'Debug Display Formatter Result',
    io: 'BufRead Read Write read_to_string(reader):Result<String> stdin():Stdin stdout()',
    iter: `FromIterator Peekable from_fn(|| …):Iter once(value):Iter<A> repeat(value):Iter<A>
      successors(first, |x| …):Iter`,
    mem: 'replace(&mut dest, value):A size_of::<T>():usize swap(&mut a, &mut b) take(&mut dest):A',
    ops: 'Add AddAssign Deref Index IndexMut Mul Neg Not Range Rem Sub',
    rc: 'Rc Weak',
    str: 'Chars FromStr from_utf8(&bytes):Result<str>',
    time: 'Duration Instant',
  },
};

const CPP_LIST = `assign(n, value) back():T begin():iterator<T> clear() emplace(position, args) emplace_back(args):T
  empty():bool end():iterator<T> erase(position):iterator<T> front():T insert(position, value):iterator<T> pop_back()
  push_back(value) rbegin():iterator<T> rend():iterator<T> resize(n) size():size_t swap(other)`;
const CPP_SET = `begin():iterator<T> clear() contains(key):bool count(key):size_t emplace(args) empty():bool
  end():iterator<T> erase(key) find(key):iterator<T> insert(value) merge(source) size():size_t swap(other)`;
const CPP_MAP = `begin():iterator<pair<K,V>> clear() contains(key):bool count(key):size_t emplace(key, value)
  empty():bool end():iterator<pair<K,V>> erase(key) find(key):iterator<pair<K,V>> insert({key, value}) merge(source)
  size():size_t swap(other)`;
const CPP_ORDERED = `lower_bound(key):iterator<T> rbegin():iterator<T> rend():iterator<T> upper_bound(key):iterator<T>`;
const CPP_ORDERED_MAP = CPP_ORDERED.replaceAll('<T>', '<pair<K,V>>');

const CPP = {
  keywords: `alignas auto bool break case catch char class const consteval constexpr const_cast continue decltype
    default delete do double dynamic_cast else enum explicit extern false float for friend if inline int long mutable
    namespace new noexcept nullptr operator private protected public reinterpret_cast requires return short signed
    sizeof static static_assert static_cast struct switch template this throw true try typedef typename union unsigned
    using virtual void volatile while`,
  constants: `INT_MAX INT_MIN LLONG_MAX LLONG_MIN LONG_MAX LONG_MIN UINT_MAX ULLONG_MAX CHAR_BIT DBL_MAX DBL_EPSILON
    FLT_MAX SIZE_MAX`,
  functions: 'assert(condition) printf(format, …) scanf(format, …)',
  classes: 'int8_t int16_t int32_t int64_t size_t uint8_t uint16_t uint32_t uint64_t',
  types: {
    'vector<T> of T': `${CPP_LIST} at(i):T capacity():size_t data() reserve(n) shrink_to_fit()`,
    'deque<T> of T': `${CPP_LIST} at(i):T emplace_front(args):T pop_front() push_front(value)`,
    'list<T> of T': `${CPP_LIST} emplace_front(args):T merge(other) pop_front() push_front(value) remove(value)
      remove_if(predicate) reverse() sort() splice(position, other) unique()`,
    'array<T> of T': `at(i):T back():T begin():iterator<T> data() empty():bool end():iterator<T> fill(value) front():T
      rbegin():iterator<T> rend():iterator<T> size():size_t swap(other)`,
    'string of char': `append(str):string assign(str) at(i):char back():char begin():iterator<char> c_str() clear()
      compare(other):int data() empty():bool end():iterator<char> ends_with(suffix):bool erase(pos, count):string
      find(str, pos=0):size_t find_first_not_of(chars):size_t find_first_of(chars):size_t
      find_last_not_of(chars):size_t find_last_of(chars):size_t front():char insert(pos, str):string length():size_t
      pop_back() push_back(c) rbegin():iterator<char> rend():iterator<char> replace(pos, count, str):string reserve(n)
      resize(n) rfind(str):size_t size():size_t starts_with(prefix):bool substr(pos, count):string swap(other)`,
    'string_view of char': `at(i):char back():char begin():iterator<char> data() empty():bool end():iterator<char>
      ends_with(suffix):bool find(str, pos=0):size_t front():char length():size_t remove_prefix(n) remove_suffix(n)
      rfind(str):size_t size():size_t starts_with(prefix):bool substr(pos, count):string_view`,
    'set<T> of T': `${CPP_SET} ${CPP_ORDERED}`,
    'multiset<T> of T': `${CPP_SET} ${CPP_ORDERED}`,
    'unordered_set<T> of T': `${CPP_SET} reserve(n)`,
    'unordered_multiset<T> of T': `${CPP_SET} reserve(n)`,
    'map<K,V> of pair<K,V>': `${CPP_MAP} ${CPP_ORDERED_MAP} at(key):V insert_or_assign(key, value)
      try_emplace(key, args)`,
    'multimap<K,V> of pair<K,V>': `${CPP_MAP} ${CPP_ORDERED_MAP} equal_range(key)`,
    'unordered_map<K,V> of pair<K,V>': `${CPP_MAP} at(key):V insert_or_assign(key, value) reserve(n)
      try_emplace(key, args)`,
    'queue<T>': 'back():T emplace(args) empty():bool front():T pop() push(value) size():size_t swap(other)',
    'stack<T>': 'emplace(args) empty():bool pop() push(value) size():size_t swap(other) top():T',
    'priority_queue<T>': 'emplace(args) empty():bool pop() push(value) size():size_t swap(other) top():T',
    'pair<A,B>': 'first:A second:B swap(other)',
    'optional<T>': 'emplace(args):T has_value():bool reset() swap(other) value():T value_or(default):T',
    'unique_ptr<T>': 'get() release() reset(pointer) swap(other)',
    'shared_ptr<T>': 'get() reset(pointer) swap(other) use_count():int',
    'weak_ptr<T>': 'expired():bool lock():shared_ptr<T> reset() use_count():int',
    bitset: `all():bool any():bool count():size_t flip(i) none():bool reset(i) set(i, value=true) size():size_t
      test(i):bool to_string():string to_ullong() to_ulong()`,
    stringstream: `clear() eof():bool fail():bool get(c) good():bool ignore(n, delimiter) peek() put(c)
      read(buffer, n) str():string write(buffer, n)`,
    istream: `clear() eof():bool fail():bool get(c) good():bool ignore(n, delimiter) peek() read(buffer, n)
      tie(stream)`,
    ostream: 'fill(c) flush() precision(digits) put(c) setf(flags) width(n) write(buffer, n)',
    'iterator<T>': '',
  },
  common: `auto back begin bool cin const count cout else empty end endl erase find first for front if insert int map max
    min pair pop push push_back queue return second set size sort stack string struct swap top unordered_map
    unordered_set vector void while`,
  aliases: 'istringstream=stringstream ostringstream=stringstream const_iterator=iterator reverse_iterator=iterator',
  wrappers: '',
  derefs: '',
  // What -> reaches through: it->first, node->val.
  pointers: 'iterator optional unique_ptr shared_ptr',
  modules: {
    std: `abs(x):A accumulate(first, last, init) adjacent_find(first, last):A all_of(first, last, predicate):bool
      any_of(first, last, predicate):bool array back_inserter(container) begin(container)
      binary_search(first, last, value):bool bitset cerr:ostream cin:istream clamp(value, low, high):A
      copy(first, last, out) copy_if(first, last, out, predicate) count(first, last, value)
      count_if(first, last, predicate) cout:ostream deque distance(first, last) end(container) endl
      equal(first1, last1, first2):bool exchange(obj, value):A fill(first, last, value) fill_n(first, count, value)
      find(first, last, value):A find_if(first, last, predicate):A find_if_not(first, last, predicate):A fixed
      for_each(first, last, fn) forward_list function gcd(a, b):A generate(first, last, fn) get<i>(tuple)
      getline(stream, str) greater hash includes(first1, last1, first2, last2):bool
      inner_product(first1, last1, first2, init) inserter(container, position) iota(first, last, value)
      is_permutation(first1, last1, first2):bool is_sorted(first, last):bool isalnum(c) isalpha(c) isdigit(c)
      islower(c) isspace(c) isupper(c) istream istringstream iter_swap(a, b) lcm(a, b):A left less list
      lower_bound(first, last, value):A make_heap(first, last) make_pair(a, b) make_shared<T>(args):shared_ptr<G>
      make_tuple(args) make_unique<T>(args):unique_ptr<G> map max(a, b):A max_element(first, last):A
      merge(first1, last1, first2, last2, out) min(a, b):A min_element(first, last):A minmax(a, b)
      minmax_element(first, last) mismatch(first1, last1, first2) move(value):A multimap multiset next(it, n=1):A
      next_permutation(first, last):bool none_of(first, last, predicate):bool nth_element(first, nth, last)
      numeric_limits optional ostream ostringstream pair partial_sort(first, middle, last)
      partial_sum(first, last, out) partition(first, last, predicate):A pop_heap(first, last) pow(base, exp)
      prev(it, n=1):A prev_permutation(first, last):bool priority_queue push_heap(first, last) queue ranges
      reduce(first, last, init) remove(first, last, value):A remove_if(first, last, predicate):A
      replace(first, last, old, new) reverse(first, last) right rotate(first, middle, last) round(x)
      search(first1, last1, first2, last2) set set_difference(first1, last1, first2, last2, out)
      set_intersection(first1, last1, first2, last2, out) set_union(first1, last1, first2, last2, out) setfill(c)
      setprecision(n) setw(n) shared_ptr shuffle(first, last, generator) sort(first, last) sort_heap(first, last)
      sqrt(x) stable_sort(first, last) stack stod(str) stoi(str, pos, base=10):int stol(str) stoll(str) string
      string_view stringstream swap(a, b) tie(args) to_string(value):string tolower(c) toupper(c)
      transform(first, last, out, fn) tuple unique(first, last):A unique_ptr unordered_map unordered_multimap
      unordered_multiset unordered_set upper_bound(first, last, value):A variant vector views weak_ptr`,
    numeric_limits: 'epsilon() infinity() lowest() max() min()',
    string: 'npos',
  },
  headers: `algorithm array bit bitset cassert cctype climits cmath compare concepts cstdint cstdio cstdlib cstring
    deque forward_list functional iomanip iostream iterator limits list map memory numbers numeric optional ostream
    queue random ranges set span sstream stack stdexcept string string_view tuple type_traits unordered_map
    unordered_set utility variant vector bits/stdc++.h`,
};

export const NAMES = { python: PYTHON, javascript: JAVASCRIPT, rust: RUST, cpp: CPP };
